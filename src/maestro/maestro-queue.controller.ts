import {
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ConversationService } from '../chatbot/services/conversation.service';
import { MaestroLaunchGuard } from './maestro-launch';
import {
  MaestroQueueService,
  type ItemOutcome,
} from './services/maestro-queue.service';
import {
  EnqueueMaestroMessageDto,
  ReorderMaestroQueueDto,
  UpdateQueuedMaestroMessageDto,
} from './dto/send-message.dto';

type QueueErrorCode =
  | 'NO_ACTIVE_TURN'
  | 'QUEUE_FULL'
  | 'ALREADY_TAKEN'
  | 'QUEUE_ITEM_NOT_FOUND'
  | 'QUEUE_UNAVAILABLE';

const COPY: Record<QueueErrorCode, string> = {
  NO_ACTIVE_TURN: 'Maestro is not working on anything right now.',
  QUEUE_FULL: 'Up to 10 messages can wait at once.',
  ALREADY_TAKEN: 'Maestro has already picked this message up.',
  QUEUE_ITEM_NOT_FOUND: 'That queued message does not exist.',
  QUEUE_UNAVAILABLE: 'The message queue is briefly unavailable. Try again.',
};

/** The shape the client branches on: `{ code }`, plus the usual fields. */
function queueError(code: QueueErrorCode) {
  const body = (statusCode: number, error: string) => ({
    statusCode,
    error,
    code,
    message: COPY[code],
  });
  if (code === 'QUEUE_ITEM_NOT_FOUND') {
    return new NotFoundException(body(404, 'Not Found'));
  }
  if (code === 'QUEUE_UNAVAILABLE') {
    return new ServiceUnavailableException(body(503, 'Service Unavailable'));
  }
  return new ConflictException(body(409, 'Conflict'));
}

function throwUnlessOk(outcome: ItemOutcome): void {
  if (outcome === 'ok') return;
  throw queueError(
    outcome === 'NOT_FOUND'
      ? 'QUEUE_ITEM_NOT_FOUND'
      : outcome === 'UNAVAILABLE'
        ? 'QUEUE_UNAVAILABLE'
        : 'ALREADY_TAKEN',
  );
}

/**
 * Messages typed while a Maestro turn is running. They wait in a queue and
 * the running turn picks them up at its next tool boundary; whatever is left
 * when the turn ends comes back in its final SSE event (`done.queue`).
 *
 * Same guards as MaestroController (signed in, Maestro launched for the
 * caller) and the same ownership rule as its conversation routes: only the
 * conversation's own user, 404 for a conversation that does not exist.
 */
@Controller('maestro/conversations/:conversationId/queue')
@UseGuards(JwtAuthGuard, MaestroLaunchGuard)
export class MaestroQueueController {
  constructor(
    private readonly conversations: ConversationService,
    private readonly queue: MaestroQueueService,
  ) {}

  private async assertOwner(conversationId: string, userId: string) {
    // 404 when it does not exist (findById throws NotFoundException).
    const conversation = await this.conversations.findById(conversationId);
    if (conversation.userId !== userId) {
      throw new ForbiddenException('Not your conversation');
    }
  }

  /**
   * 201 `{ id, status: 'queued' }`. 409 NO_ACTIVE_TURN when no turn is
   * running (the client then sends it as a normal message), 409 QUEUE_FULL
   * past ten, 409 ALREADY_TAKEN for an id that was already picked up.
   */
  @Post()
  @HttpCode(HttpStatus.CREATED)
  async enqueue(
    @CurrentUser() user: { userId: string },
    @Param('conversationId') conversationId: string,
    @Body() dto: EnqueueMaestroMessageDto,
  ) {
    await this.assertOwner(conversationId, user.userId);
    const outcome = await this.queue.enqueue(conversationId, {
      id: dto.id,
      text: dto.text,
    });
    if (outcome !== 'queued') throw queueError(outcome);
    return { id: dto.id, status: 'queued' as const };
  }

  /**
   * 200 `{ ids }`: the order now, with ids no longer queued dropped. Declared
   * before `:id` only for readability — PUT and PATCH never collide.
   */
  @Put('order')
  @HttpCode(HttpStatus.OK)
  async reorder(
    @CurrentUser() user: { userId: string },
    @Param('conversationId') conversationId: string,
    @Body() dto: ReorderMaestroQueueDto,
  ) {
    await this.assertOwner(conversationId, user.userId);
    const ids = await this.queue.reorder(conversationId, dto.ids);
    if (ids === null) throw queueError('QUEUE_UNAVAILABLE');
    return { ids };
  }

  /** 200 `{ id, text }`, or 409 ALREADY_TAKEN once it was picked up. */
  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  async update(
    @CurrentUser() user: { userId: string },
    @Param('conversationId') conversationId: string,
    @Param('id') id: string,
    @Body() dto: UpdateQueuedMaestroMessageDto,
  ) {
    await this.assertOwner(conversationId, user.userId);
    throwUnlessOk(await this.queue.update(conversationId, id, dto.text));
    return { id, text: dto.text };
  }

  /** 204, or 409 ALREADY_TAKEN once it was picked up. */
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentUser() user: { userId: string },
    @Param('conversationId') conversationId: string,
    @Param('id') id: string,
  ): Promise<void> {
    await this.assertOwner(conversationId, user.userId);
    throwUnlessOk(await this.queue.remove(conversationId, id));
  }
}
