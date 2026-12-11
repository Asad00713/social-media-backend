import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RequireCapability } from '../workspace-members/require-capability.decorator';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import {
  CreateNetworkRequestDto,
  UpdateChannelSettingsDto,
  type ChannelsSummaryResponse,
  type NetworkRequestResponse,
  type PauseChannelResponse,
  type ResumeChannelResponse,
} from './dto/channel-hub.dto';
import type { ChannelResponseDto } from './dto/channel.dto';
import { PublicChannelsInterceptor } from './lib/public-channels.interceptor';
import { ChannelPauseService } from './services/channel-pause.service';
import { ChannelSettingsService } from './services/channel-settings.service';
import { ChannelSummaryService } from './services/channel-summary.service';
import { NetworkRequestsService } from './services/network-requests.service';

/**
 * The redesigned Channels page: card summaries, the user's pause, a
 * channel's settings, and "Request a network".
 *
 * Shares the `channels/workspaces/:workspaceId` prefix with ChannelsController,
 * whose `GET workspaces/:workspaceId/:channelId` would read `summary` as a
 * channel id. ChannelsModule lists this controller FIRST, so its routes are
 * registered (and matched) before that one - see channels.module.spec.ts.
 */
@Controller('channels/workspaces/:workspaceId')
@UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
// Channels in a response go through the public serializer (no secrets).
@UseInterceptors(PublicChannelsInterceptor)
export class ChannelHubController {
  constructor(
    private readonly summaries: ChannelSummaryService,
    private readonly pauses: ChannelPauseService,
    private readonly networkRequests: NetworkRequestsService,
    private readonly settings: ChannelSettingsService,
  ) {}

  /** Every card's numbers in one request. Anyone who can see the channels. */
  @RequireCapability('posts:view')
  @Get('summary')
  async summary(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
  ): Promise<ChannelsSummaryResponse> {
    return this.summaries.getSummary(workspaceId);
  }

  /**
   * Same capability as disconnecting a channel: a pause stops the whole
   * team's publishing to it, so it is an admin action (QA #24).
   */
  @RequireCapability('channels:connect')
  @Post(':channelId/pause')
  @HttpCode(HttpStatus.OK)
  async pause(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('channelId', ParseIntPipe) channelId: number,
    @CurrentUser() user: { userId: string },
  ): Promise<PauseChannelResponse> {
    return this.pauses.pause(workspaceId, channelId, user.userId);
  }

  @RequireCapability('channels:connect')
  @Post(':channelId/resume')
  @HttpCode(HttpStatus.OK)
  async resume(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('channelId', ParseIntPipe) channelId: number,
  ): Promise<ResumeChannelResponse> {
    return this.pauses.resume(workspaceId, channelId);
  }

  /**
   * The channel page's Settings tab: nickname and the sidebar pin. Same
   * capability as editing a channel; a member holds it. A channel of another
   * workspace is a 404.
   */
  @RequireCapability('channels:manage')
  @Patch(':channelId/settings')
  async updateSettings(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('channelId', ParseIntPipe) channelId: number,
    @Body() dto: UpdateChannelSettingsDto,
  ): Promise<ChannelResponseDto> {
    return this.settings.update(workspaceId, channelId, dto);
  }

  /** Asking for a network we do not support yet spends nothing, so a member may. */
  @RequireCapability('channels:manage')
  @Post('network-requests')
  @HttpCode(HttpStatus.CREATED)
  async requestNetwork(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() dto: CreateNetworkRequestDto,
  ): Promise<NetworkRequestResponse> {
    return this.networkRequests.create(workspaceId, user.userId, dto);
  }
}
