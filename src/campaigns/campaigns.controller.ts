import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Body,
  Param,
  ParseUUIDPipe,
  BadRequestException,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { PlanFeatureGuard } from '../billing/plan/plan-feature.guard';
import { RequiresFeature } from '../billing/plan/requires-feature.decorator';
import { RequireCapability } from '../workspace-members/require-capability.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CampaignsLaunchGuard } from './campaigns-launch';
import { CampaignsService } from './campaigns.service';
import {
  CreateSimpleCampaignDto,
  CreateDripCampaignDto,
  UpdateCampaignDto,
  ListCampaignsQueryDto,
  AddDayDto,
  DuplicateDayDto,
  SetDaySkipDto,
  AddEventDto,
  UpdateEventDto,
  RemoveEventDto,
  AiEventDto,
  SetSyncDto,
  SetEventOwnDto,
} from './dto/campaigns.dto';
import { MAX_SPAN_RANGE_DAYS, SpansQueryDto } from './dto/spans-query.dto';

@Controller('campaigns')
@UseGuards(
  JwtAuthGuard,
  CampaignsLaunchGuard,
  WorkspaceRoleGuard,
  PlanFeatureGuard,
)
export class CampaignsController {
  constructor(private readonly campaignsService: CampaignsService) {}

  // ==========================================================================
  // Read
  // ==========================================================================

  // NOTE: `status-counts` MUST be declared before the `:id` route below, or
  // Nest will match "status-counts" as an `:id` param value.
  @RequireCapability('posts:view')
  @Get('workspaces/:workspaceId/status-counts')
  async statusCounts(@Param('workspaceId') workspaceId: string) {
    return this.campaignsService.statusCounts(workspaceId);
  }

  // NOTE: like `status-counts`, `spans` MUST stay above the `:id` route.
  @RequireCapability('posts:view')
  @Get('workspaces/:workspaceId/spans')
  async spans(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Query() query: SpansQueryDto,
  ) {
    const from = new Date(query.from);
    const to = new Date(query.to);
    if (from.getTime() > to.getTime()) {
      throw new BadRequestException('`from` must not be after `to`');
    }
    const days = (to.getTime() - from.getTime()) / 86_400_000;
    if (days > MAX_SPAN_RANGE_DAYS) {
      throw new BadRequestException(
        `The window may span at most ${MAX_SPAN_RANGE_DAYS} days`,
      );
    }
    return this.campaignsService.listSpans(workspaceId, from, to);
  }

  @RequireCapability('posts:view')
  @Get('workspaces/:workspaceId')
  async list(
    @Param('workspaceId') workspaceId: string,
    @Query() query: ListCampaignsQueryDto,
  ) {
    return this.campaignsService.list(workspaceId, {
      status: query.status && query.status !== 'all' ? query.status : undefined,
      search: query.search,
    });
  }

  @RequireCapability('posts:view')
  @Get('workspaces/:workspaceId/:id')
  async getOne(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
  ) {
    return this.campaignsService.getOne(workspaceId, id);
  }

  // ==========================================================================
  // Write — CRUD
  // ==========================================================================

  @RequireCapability('posts:publish')
  @Post('workspaces/:workspaceId')
  @HttpCode(HttpStatus.CREATED)
  async createSimple(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: CreateSimpleCampaignDto,
  ) {
    return this.campaignsService.createSimple(workspaceId, user.userId, dto);
  }

  // Gated per route, not on the class: Simple (bulk) campaigns stay on
  // Free per the matrix, and only Drip costs real AI money per platform
  // per slot. A class-level gate would take campaigns from Free entirely.
  @RequiresFeature('campaigns:drip')
  @RequireCapability('posts:publish')
  @Post('workspaces/:workspaceId/drip')
  @HttpCode(HttpStatus.CREATED)
  async createDrip(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body() dto: CreateDripCampaignDto,
  ) {
    return this.campaignsService.createDrip(workspaceId, user.userId, dto);
  }

  @RequireCapability('posts:publish')
  @Patch('workspaces/:workspaceId/:id')
  async update(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
    @Body() dto: UpdateCampaignDto,
  ) {
    return this.campaignsService.update(workspaceId, id, dto);
  }

  @RequireCapability('posts:publish')
  @Delete('workspaces/:workspaceId/:id')
  @HttpCode(HttpStatus.OK)
  async remove(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
  ) {
    await this.campaignsService.remove(workspaceId, id);
    return { message: 'Campaign deleted successfully' };
  }

  // ==========================================================================
  // Lifecycle
  // ==========================================================================

  @RequireCapability('posts:publish')
  @Post('workspaces/:workspaceId/:id/launch')
  @HttpCode(HttpStatus.OK)
  async launch(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.campaignsService.launch(workspaceId, id, user.userId);
  }

  @RequireCapability('posts:publish')
  @Post('workspaces/:workspaceId/:id/pause')
  @HttpCode(HttpStatus.OK)
  async pause(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
  ) {
    return this.campaignsService.pause(workspaceId, id);
  }

  @RequireCapability('posts:publish')
  @Post('workspaces/:workspaceId/:id/resume')
  @HttpCode(HttpStatus.OK)
  async resume(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.campaignsService.resume(workspaceId, id, user.userId);
  }

  @RequireCapability('posts:publish')
  @Post('workspaces/:workspaceId/:id/duplicate')
  @HttpCode(HttpStatus.OK)
  async duplicate(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.campaignsService.duplicate(workspaceId, user.userId, id);
  }

  // ==========================================================================
  // Days
  // ==========================================================================

  @RequireCapability('posts:publish')
  @Post('workspaces/:workspaceId/:id/days')
  @HttpCode(HttpStatus.OK)
  async addDay(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
    @Body() dto: AddDayDto,
  ) {
    return this.campaignsService.addDay(workspaceId, id, dto.date);
  }

  @RequireCapability('posts:publish')
  @Delete('workspaces/:workspaceId/:id/days/:date')
  @HttpCode(HttpStatus.OK)
  async removeDay(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
    @Param('date') date: string,
  ) {
    return this.campaignsService.removeDay(workspaceId, id, date);
  }

  /** Copies a day's posts onto another day. */
  @RequireCapability('posts:publish')
  @Post('workspaces/:workspaceId/:id/days/:date/duplicate')
  @HttpCode(HttpStatus.OK)
  async duplicateDay(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
    @Param('date') date: string,
    @Body() dto: DuplicateDayDto,
  ) {
    return this.campaignsService.duplicateDay(workspaceId, id, date, dto.date);
  }

  @RequireCapability('posts:publish')
  @Patch('workspaces/:workspaceId/:id/days/:date')
  async setDaySkip(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
    @Param('date') date: string,
    @Body() dto: SetDaySkipDto,
  ) {
    return this.campaignsService.setDaySkip(workspaceId, id, date, dto.skip);
  }

  // ==========================================================================
  // Events (slots)
  // ==========================================================================

  @RequireCapability('posts:publish')
  @Post('workspaces/:workspaceId/:id/events')
  @HttpCode(HttpStatus.OK)
  async addEvent(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
    @Body() dto: AddEventDto,
  ) {
    return this.campaignsService.addEvent(workspaceId, id, dto);
  }

  @RequireCapability('posts:publish')
  @Patch('workspaces/:workspaceId/:id/events')
  async updateEvent(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
    @Body() dto: UpdateEventDto,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.campaignsService.updateEvent(workspaceId, id, dto, user.userId);
  }

  @RequireCapability('posts:publish')
  @Delete('workspaces/:workspaceId/:id/events')
  @HttpCode(HttpStatus.OK)
  async removeEvent(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
    @Body() dto: RemoveEventDto,
  ) {
    return this.campaignsService.removeEvent(workspaceId, id, dto);
  }

  // ==========================================================================
  // Sync: one post on more days
  // ==========================================================================

  @RequireCapability('posts:publish')
  @Put('workspaces/:workspaceId/:id/sync')
  async setSync(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
    @Body() dto: SetSyncDto,
  ) {
    return this.campaignsService.setSync(workspaceId, id, dto);
  }

  @RequireCapability('posts:publish')
  @Patch('workspaces/:workspaceId/:id/events/sync')
  async setEventOwn(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
    @Body() dto: SetEventOwnDto,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return this.campaignsService.setEventOwn(workspaceId, id, dto, user.userId);
  }

  // ==========================================================================
  // AI mock (Phase 1)
  // ==========================================================================

  @RequireCapability('posts:publish')
  @Post('workspaces/:workspaceId/:id/events/ai/generate')
  @HttpCode(HttpStatus.OK)
  async generateAi(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
    @Body() dto: AiEventDto,
  ) {
    return this.campaignsService.generateAi(
      workspaceId,
      id,
      dto.date,
      dto.channelId,
    );
  }

  @RequireCapability('posts:publish')
  @Post('workspaces/:workspaceId/:id/events/ai/approve')
  @HttpCode(HttpStatus.OK)
  async approveAi(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
    @Body() dto: AiEventDto,
  ) {
    return this.campaignsService.approveAi(
      workspaceId,
      id,
      dto.date,
      dto.channelId,
    );
  }

  @RequireCapability('posts:publish')
  @Post('workspaces/:workspaceId/:id/events/ai/skip')
  @HttpCode(HttpStatus.OK)
  async skipAi(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
    @Body() dto: AiEventDto,
  ) {
    return this.campaignsService.skipAi(
      workspaceId,
      id,
      dto.date,
      dto.channelId,
    );
  }
}
