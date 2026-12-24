import { Injectable } from '@nestjs/common';
import { AnalyticsService } from '../../channels/analytics/services/analytics.service';
import { ConnectLinksService } from '../../channels/connect-links/connect-links.service';
import { ChannelDisconnectService } from '../../channels/services/channel-disconnect.service';
import { ChannelPauseService } from '../../channels/services/channel-pause.service';
import { ChannelSettingsService } from '../../channels/services/channel-settings.service';
import type { ChannelService } from '../../channels/services/channel.service';
import type { DiscordService } from '../../channels/services/discord.service';
import { GoogleOauthRevokeService } from '../../channels/services/google-oauth-revoke.service';
import { YoutubeDataDeletionService } from '../../channels/services/youtube-data-deletion.service';
import {
  PLATFORM_CONFIG,
  type SupportedPlatform,
} from '../../drizzle/schema/channels.schema';
import { TemplateDraftsService } from '../../whatsapp-templates/template-drafts.service';
import { TemplateReadService } from '../../whatsapp-templates/template-read.service';
import { TemplateSyncService } from '../../whatsapp-templates/template-sync.service';
import { TemplateGroupOpsService } from '../../whatsapp-templates/services/template-group-ops.service';
import { TemplateTestSendService } from '../../whatsapp-templates/services/template-test-send.service';
import { TemplateWritesService } from '../../whatsapp-templates/services/template-writes.service';

/**
 * The services behind the channel, connect-link, Discord inbox and WhatsApp
 * template tools, in one provider so MaestroService takes one parameter, not
 * thirteen. Each is the very service the REST route calls, so a Maestro
 * action has the same checks (workspace scope, channel-slot limit, Meta's
 * rules, the test-send limiter) and side effects as the button.
 */
@Injectable()
export class MaestroChannelAdminServices {
  constructor(
    readonly pauses: ChannelPauseService,
    readonly settings: ChannelSettingsService,
    readonly disconnects: ChannelDisconnectService,
    readonly analytics: AnalyticsService,
    readonly youtubeData: YoutubeDataDeletionService,
    readonly googleRevoke: GoogleOauthRevokeService,
    readonly connectLinks: ConnectLinksService,
    readonly templateReads: TemplateReadService,
    readonly templateSync: TemplateSyncService,
    readonly templateDrafts: TemplateDraftsService,
    readonly templateWrites: TemplateWritesService,
    readonly templateGroupOps: TemplateGroupOpsService,
    readonly templateTestSend: TemplateTestSendService,
  ) {}
}

/** What the channel tools close over. Narrowed so specs stub only what is used. */
export interface ChannelAdminDeps {
  channels: Pick<
    ChannelService,
    | 'getChannelById'
    | 'getWorkspaceChannels'
    | 'reorderChannels'
    | 'getAccessToken'
  >;
  pauses: Pick<ChannelPauseService, 'pause' | 'resume' | 'countScheduled'>;
  settings: Pick<ChannelSettingsService, 'update'>;
  disconnects: Pick<ChannelDisconnectService, 'disconnect' | 'restore'>;
  analytics: Pick<AnalyticsService, 'requestManualRefresh'>;
  youtubeData: Pick<
    YoutubeDataDeletionService,
    'deleteAllYoutubeData' | 'deactivateChannel'
  >;
  googleRevoke: Pick<GoogleOauthRevokeService, 'revokeIfLastGoogleChannel'>;
}

export interface ConnectLinkDeps {
  connectLinks: Pick<
    ConnectLinksService,
    'create' | 'list' | 'resend' | 'revoke'
  >;
}

export interface DiscordInboxDeps {
  channels: Pick<ChannelService, 'getChannelById' | 'getWorkspaceChannels'>;
  discord: Pick<DiscordService, 'listGuildChannels' | 'saveInboxChannels'>;
}

export interface WhatsAppTemplateDeps {
  templateReads: Pick<
    TemplateReadService,
    'listAccounts' | 'listGroups' | 'getGroup' | 'findRowInWorkspace'
  >;
  templateSync: Pick<TemplateSyncService, 'syncWorkspace'>;
  templateDrafts: Pick<TemplateDraftsService, 'create' | 'update'>;
  templateWrites: Pick<TemplateWritesService, 'submit'>;
  templateGroupOps: Pick<TemplateGroupOpsService, 'delete'>;
  templateTestSend: Pick<TemplateTestSendService, 'send'>;
}

/** A channel id argument: a positive integer, or a plain refusal. */
export function channelIdArg(
  args: Record<string, unknown>,
  key = 'channelId',
): number {
  const raw = args[key];
  const id =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : NaN;
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(
      `Give the channel id (${key}) — list_channels shows each channel's id.`,
    );
  }
  return id;
}

/** "Facebook", "Instagram"... from the platform id. */
export function platformName(platform: string): string {
  return PLATFORM_CONFIG[platform as SupportedPlatform]?.name ?? platform;
}

/** How a card names a channel: "Brand IG (Instagram)". */
export function describeChannel(ch: {
  displayName?: string | null;
  accountName?: string | null;
  platform: string;
}): string {
  const name = ch.displayName || ch.accountName || platformName(ch.platform);
  return `"${name}" (${platformName(ch.platform)})`;
}

/** "1 scheduled post" / "3 scheduled posts". */
export function scheduledPosts(n: number): string {
  return `${n} scheduled post${n === 1 ? '' : 's'}`;
}
