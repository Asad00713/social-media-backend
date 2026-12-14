import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  Res,
  UseGuards,
  HttpCode,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { assertPublicAttachmentUrl } from '../common/net/attachment-refusal';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { WorkspaceAccessService } from '../workspace-members/workspace-access.service';
import {
  MAESTRO_ROLE_REFUSAL,
  MaestroService,
} from './services/maestro.service';
import { MaestroLaunchGuard } from './maestro-launch';
import {
  MentionSearchService,
  MENTION_TYPES,
  type MentionType,
} from './services/mention-search.service';
import { BridgeService } from './bridge/services/bridge.service';
import {
  ConnectWhatsAppAgentDto,
  TelegramLinkTokenDto,
} from './bridge/dto/bridge.dto';
import { WhatsAppAgentService } from './bridge/whatsapp-agent/whatsapp-agent.service';
import {
  CreateMaestroConversationDto,
  MaestroWorkspaceDto,
  PresignMaestroAttachmentDto,
  SendMaestroMessageDto,
  SetFeedbackDto,
  SetMaestroKeyDto,
  SetMaestroToneDto,
} from './dto/send-message.dto';

/**
 * `MaestroLaunchGuard` closes EVERY route here while `MAESTRO_ENABLED` is not
 * 'true' (403 MAESTRO_COMING_SOON) -- reads and settings included -- except
 * for callers listed in `MAESTRO_TESTER_EMAILS`. Gating the
 * whole controller is the simple, consistent choice: the frontend hides
 * Maestro anyway, several "settings" routes are not read-only (saving a key
 * calls Anthropic to validate it, link-token mints a bridge link, creating a
 * conversation writes a row), and a per-route list is the one somebody
 * forgets to extend. It runs after `JwtAuthGuard`, so an anonymous caller
 * still gets 401, not a hint that Maestro exists.
 */
@Controller('maestro')
@UseGuards(JwtAuthGuard, MaestroLaunchGuard)
export class MaestroController {
  private readonly logger = new Logger(MaestroController.name);

  constructor(
    private readonly maestro: MaestroService,
    private readonly bridge: BridgeService,
    private readonly mentions: MentionSearchService,
    private readonly access: WorkspaceAccessService,
    private readonly whatsappAgent: WhatsAppAgentService,
  ) {}

  /** List the caller's Maestro bridge connections (Telegram/WhatsApp/Email). */
  @Get('bridge/links')
  async listBridgeLinks(
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return { links: await this.bridge.listLinks(user.userId) };
  }

  /** Issue a Telegram connect deep link for the in-app "Connect Telegram" button. */
  @Post('bridge/telegram/link-token')
  @HttpCode(HttpStatus.OK)
  async createTelegramLinkToken(
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: TelegramLinkTokenDto,
  ) {
    const deepLink = await this.bridge.telegramDeepLink(
      user.userId,
      dto.workspaceId,
    );
    return { deepLink };
  }

  /** Issue a WhatsApp connect deep link for the in-app "Connect WhatsApp" button. */
  @Post('bridge/whatsapp/link-token')
  @HttpCode(HttpStatus.OK)
  async createWhatsAppLinkToken(
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: TelegramLinkTokenDto,
  ) {
    const deepLink = await this.bridge.whatsappDeepLink(
      user.userId,
      dto.workspaceId,
    );
    return { deepLink };
  }

  /**
   * The caller's WhatsApp agent connection (WhatsApp Agent Platform), or
   * `{ agent: null }`. Never returns the key or its fingerprint.
   */
  @Get('bridge/whatsapp-agent')
  async getWhatsAppAgent(
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.whatsappAgent.status(user.userId);
  }

  /**
   * Connect Maestro to the caller's own WhatsApp agent with its API key.
   * One WhatsApp agent per user (a new key replaces the old connection).
   * 200 `{ agent: { status: 'awaiting_hello', ... } }`; 422
   * WA_AGENT_KEY_INVALID, 409 WA_AGENT_KEY_TAKEN / WA_AGENT_KEY_IN_USE,
   * 503 WA_AGENT_UNAVAILABLE.
   */
  @Post('bridge/whatsapp-agent')
  @HttpCode(HttpStatus.OK)
  async connectWhatsAppAgent(
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: ConnectWhatsAppAgentDto,
  ) {
    return this.whatsappAgent.connect(user.userId, dto.workspaceId, dto.apiKey);
  }

  /** Disconnect it: the key is wiped. Idempotent. `{ agent: null }`. */
  @Delete('bridge/whatsapp-agent')
  @HttpCode(HttpStatus.OK)
  async disconnectWhatsAppAgent(
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.whatsappAgent.disconnect(user.userId);
  }

  /** Create a new Maestro conversation. */
  @Post('conversations')
  @HttpCode(HttpStatus.CREATED)
  async createConversation(
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: CreateMaestroConversationDto,
  ) {
    await this.access.assertCanOrExplain(
      dto.workspaceId,
      user.userId,
      'posts:draft',
      MAESTRO_ROLE_REFUSAL,
    );
    const conversation = await this.maestro.createConversation(
      user.userId,
      dto.workspaceId,
      dto.title,
    );
    return { conversation };
  }

  /** List the caller's conversations in a workspace (history panel). */
  @Get('conversations')
  async listConversations(
    @CurrentUser() user: { userId: string; email: string },
    @Query('workspaceId') workspaceId: string,
  ) {
    const conversations = await this.maestro.listConversations(
      user.userId,
      workspaceId,
    );
    return { conversations };
  }

  /** Issue a presigned R2 upload URL for a chat attachment (image/PDF). */
  @Post('attachments/presign')
  @HttpCode(HttpStatus.OK)
  async presignAttachment(
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: PresignMaestroAttachmentDto,
  ) {
    await this.access.assertCan(dto.workspaceId, user.userId, 'posts:draft');
    return this.maestro.presignAttachment(user.userId, dto);
  }

  /**
   * Rows for the composer's `@` picker.
   *
   * `q` empty means "just opened" -- the picker shows recent items rather than
   * an empty box asking the user to type, matching how ClickUp's behaves.
   */
  @Get('mentions')
  async searchMentions(
    @CurrentUser() user: { userId: string; email: string },
    @Query('workspaceId') workspaceId: string,
    @Query('q') q?: string,
    @Query('type') type?: string,
  ) {
    await this.access.assertCan(workspaceId, user.userId, 'posts:view');
    return this.mentions.search({
      workspaceId,
      userId: user.userId,
      query: q ?? '',
      type: (MENTION_TYPES as readonly string[]).includes(type ?? '')
        ? (type as MentionType)
        : undefined,
    });
  }

  /**
   * The caller's own Maestro reply style. Per-user, not per-workspace: one
   * workspace holds people of very different technical comfort.
   * The id comes from the token, so nobody can read or set someone else's.
   */
  @Get('tone')
  async getTone(@CurrentUser() user: { userId: string; email: string }) {
    return { tone: await this.maestro.getTone(user.userId) };
  }

  /** Set the caller's Maestro reply style. */
  @Patch('tone')
  @HttpCode(HttpStatus.OK)
  async setTone(
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: SetMaestroToneDto,
  ) {
    await this.maestro.setTone(user.userId, dto.tone);
    return { tone: dto.tone };
  }

  /**
   * Maestro key + first-run wizard state (owner-only).
   * Never returns the key itself — only a masked hint like "sk-ant-…4f2a".
   */
  @Get('key')
  async getKeyStatus(
    @CurrentUser() user: { userId: string; email: string },
    @Query('workspaceId') workspaceId: string,
  ) {
    return this.maestro.getKeyStatus(user.userId, workspaceId);
  }

  /** Save the workspace's own Anthropic key (validated before storing). */
  @Post('key')
  @HttpCode(HttpStatus.OK)
  async setKey(
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: SetMaestroKeyDto,
  ) {
    return this.maestro.setOwnKey(user.userId, dto.workspaceId, dto.apiKey);
  }

  /** Remove the workspace's own key — Maestro reverts to the platform key. */
  @Post('key/remove')
  @HttpCode(HttpStatus.OK)
  async removeKey(
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: MaestroWorkspaceDto,
  ) {
    return this.maestro.removeOwnKey(user.userId, dto.workspaceId);
  }

  /** Mark the first-run Maestro wizard as completed. */
  @Post('onboarding/complete')
  @HttpCode(HttpStatus.OK)
  async completeOnboarding(
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: MaestroWorkspaceDto,
  ) {
    return this.maestro.completeOnboarding(user.userId, dto.workspaceId);
  }

  /** Current AI-token budget for the workspace (powers the UI meter). */
  @Get('usage')
  async getUsage(
    @CurrentUser() user: { userId: string; email: string },
    @Query('workspaceId') workspaceId: string,
  ) {
    await this.access.assertCan(workspaceId, user.userId, 'analytics:view');
    const budget = await this.maestro.getUsage(workspaceId);
    return { budget };
  }

  /** Load a past conversation's messages (replayed into the chat view). */
  @Get('conversations/:id/messages')
  async getMessages(
    @CurrentUser() user: { userId: string; email: string },
    @Param('id') conversationId: string,
  ) {
    const messages = await this.maestro.getConversationMessages(
      conversationId,
      user.userId,
    );
    return { messages };
  }

  /** Record 👍/👎 feedback on an assistant message. */
  @Patch('messages/:id/feedback')
  async setFeedback(
    @CurrentUser() user: { userId: string; email: string },
    @Param('id') messageId: string,
    @Body() dto: SetFeedbackDto,
  ) {
    return this.maestro.setFeedback(
      messageId,
      user.userId,
      dto.feedback ?? null,
    );
  }

  /** Send a message and stream the agent's response over SSE. */
  @Post('conversations/:id/messages')
  async sendMessage(
    @CurrentUser() user: { userId: string; email: string },
    @Param('id') conversationId: string,
    @Body() dto: SendMaestroMessageDto,
    @Res() res: Response,
  ) {
    // Attachment URLs come from the body and are fetched by the runtime once
    // the stream is open, where a refusal could only be an SSE error event.
    // Check them first, so a refused one is a real 400.
    for (const att of dto.attachments ?? []) {
      await assertPublicAttachmentUrl(att.url);
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    const abortController = new AbortController();
    res.on('close', () => abortController.abort());

    try {
      for await (const ev of this.maestro.streamMessage(
        {
          conversationId,
          userId: user.userId,
          message: dto.message,
          model: dto.model,
          confirmBeforeSend: dto.confirmBeforeSend,
          webSearch: dto.webSearch,
          attachments: dto.attachments,
          approval: dto.approval,
          postAction: dto.postAction,
          runtime: dto.runtime,
          pageContext: dto.pageContext,
        },
        abortController.signal,
      )) {
        if (abortController.signal.aborted) break;
        res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
      }
    } catch (err) {
      this.logger.error(`Maestro SSE error: ${err}`);
      if (!abortController.signal.aborted) {
        res.write(
          `event: error\ndata: ${JSON.stringify({
            message: err instanceof Error ? err.message : 'Maestro failed',
          })}\n\n`,
        );
      }
    } finally {
      res.end();
    }
  }
}
