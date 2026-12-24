import { Module, forwardRef } from '@nestjs/common';
import { ChannelsController } from './channels.controller';
import { ChannelHubController } from './channel-hub.controller';
import { ConnectLinksController } from './connect-links/connect-links.controller';
import { ConnectLinksService } from './connect-links/connect-links.service';
import { ConnectLinkAccessService } from './connect-links/connect-link-access.service';
import { ConnectLinkConnectService } from './connect-links/connect-link-connect.service';
import { FacebookSelectionStore } from './connect-links/facebook-selection.store';
import { PublicConnectLinksController } from './connect-links/public-connect-links.controller';
import { EmailModule } from '../email/email.module';
import { ChannelPauseService } from './services/channel-pause.service';
import { ChannelPostsCleanupService } from './services/channel-posts-cleanup.service';
import { ChannelDisconnectService } from './services/channel-disconnect.service';
import { ChannelDisconnectProcessor } from './processors/channel-disconnect.processor';
import { ChannelSettingsService } from './services/channel-settings.service';
import { ChannelSummaryService } from './services/channel-summary.service';
import { NetworkRequestsService } from './services/network-requests.service';
import { ChannelService } from './services/channel.service';
import { ChannelConnectService } from './services/channel-connect.service';
import { OAuthService } from './services/oauth.service';
import { FacebookService } from './services/facebook.service';
import { PinterestService } from './services/pinterest.service';
import { YouTubeService } from './services/youtube.service';
import { LinkedInService } from './services/linkedin.service';
import { TikTokService } from './services/tiktok.service';
import { TikTokQuotaService } from './services/tiktok-quota.service';
import { YoutubeAuditGateService } from './services/youtube-audit-gate.service';
import {
  RedisClientProvider,
  RedisClientCloser,
} from './analytics/redis-client.provider';
import { TwitterService } from './services/twitter.service';
import { InstagramService } from './services/instagram.service';
import { ThreadsService } from './services/threads.service';
import { BlueskyService } from './services/bluesky.service';
import { MastodonService } from './services/mastodon.service';
import { MentionLookupService } from './services/mention-lookup.service';
import { GoogleOauthRevokeService } from './services/google-oauth-revoke.service';
import { YoutubeDataDeletionService } from './services/youtube-data-deletion.service';
import { GoogleDriveService } from './services/google-drive.service';
import { GooglePhotosService } from './services/google-photos.service';
import { GoogleCalendarService } from './services/google-calendar.service';
import { OutlookCalendarService } from './services/outlook-calendar.service';
import { OneDriveService } from './services/onedrive.service';
import { DropboxService } from './services/dropbox.service';
import { UnsplashService } from './services/unsplash.service';
import { RedditService } from './services/reddit.service';
import { SlackService } from './services/slack.service';
import { TelegramService } from './services/telegram.service';
import { DiscordService } from './services/discord.service';
import { DiscordGatewayService } from './services/discord-gateway.service';
import { TelegramConnectService } from './services/telegram-connect.service';
import { WhatsAppService } from './services/whatsapp.service';
import { WhatsAppOnboardingService } from './services/whatsapp-onboarding.service';
import { WhatsAppLaunch, WhatsAppLaunchGuard } from './whatsapp-launch';
import { MetaAdsClient } from '../ads/services/meta-ads.client';
import { AdAccountsService } from '../ads/services/ad-accounts.service';
import { BoostPostService } from '../ads/services/boost-post.service';
import { LeadFormService } from '../ads/services/lead-form.service';
import { LeadCampaignService } from '../ads/services/lead-campaign.service';
import { LeadIntakeService } from '../ads/services/lead-intake.service';
import { LeadIntakeProcessor } from '../ads/processors/lead-intake.processor';
import { CoexistenceStateRepository } from './coexistence/coexistence-state.repository';
import { CoexistenceSyncService } from './coexistence/coexistence-sync.service';
import { CoexistenceSyncProcessor } from './coexistence/coexistence-sync.processor';
import { WhatsAppAccountUpdateService } from './services/whatsapp-account-update.service';
import { InboxModule } from '../inbox/inbox.module';
import { DrizzleModule } from '../drizzle/drizzle.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { QueueModule } from '../queue/queue.module';
import { BullModule } from '@nestjs/bullmq';
import { CalendarSyncModule } from '../calendar-sync/calendar-sync.module';
import { CALENDAR_RECONCILE_QUEUE } from '../calendar-sync/calendar-sync.constants';
import { BillingModule } from '../billing/billing.module';
import { WorkspaceRoleModule } from '../workspace-members/workspace-role.module';
import { TokenRefreshProcessor } from './processors/token-refresh.processor';
import { TokenRefreshScheduler } from './schedulers/token-refresh.scheduler';
import { RefreshTokenExpiryScheduler } from './schedulers/refresh-token-expiry.scheduler';
import { LongLivedTokenScheduler } from './schedulers/long-lived-token.scheduler';
import { ChannelHealthModule } from './channel-health.module';
import { YoutubeAuthorizationCheckScheduler } from './schedulers/youtube-authorization-check.scheduler';

// CalendarSyncModule is imported (forwardRef — CalendarSyncModule imports this
// one back) so the OAuth callback can arm the provider push subscription the
// moment a calendar is connected, and the disconnect path can tear it down
// before the token is deleted. The reconcile queue is registered here too so the
// callback can kick an immediate first sync.
@Module({
  imports: [
    DrizzleModule,
    AnalyticsModule,
    QueueModule,
    forwardRef(() => InboxModule),
    forwardRef(() => CalendarSyncModule),
    BullModule.registerQueue({ name: CALENDAR_RECONCILE_QUEUE }),
    // Only the capability guard is needed here — import the lightweight role
    // module, NOT WorkspaceMembersModule (which pulls BillingModule and would
    // re-create a circular dependency through NotificationsModule).
    WorkspaceRoleModule,
    // The connect-link invitation email. EmailModule imports only ConfigModule.
    EmailModule,
    // Channels are pooled per ACCOUNT, so connecting one needs the account-wide
    // ceiling. BillingModule reaches back here via NotificationsModule
    // (Channels -> Billing -> Notifications -> Channels), so this must be a
    // forwardRef or the app fails to boot.
    forwardRef(() => BillingModule),
    // C2 reconnect emails (ChannelHealthNotifier).
    ChannelHealthModule,
  ],
  // ChannelHubController and ConnectLinksController FIRST: Nest registers
  // routes in this order, and ChannelsController's
  // `GET workspaces/:workspaceId/:channelId` would otherwise swallow
  // `GET workspaces/:workspaceId/summary` and `.../connect-links`.
  controllers: [
    ChannelHubController,
    ConnectLinksController,
    PublicConnectLinksController,
    ChannelsController,
  ],
  providers: [
    ChannelService,
    ChannelConnectService,
    ChannelPauseService,
    ConnectLinksService,
    ConnectLinkAccessService,
    ConnectLinkConnectService,
    FacebookSelectionStore,
    ChannelPostsCleanupService,
    ChannelDisconnectService,
    ChannelDisconnectProcessor,
    ChannelSettingsService,
    ChannelSummaryService,
    NetworkRequestsService,
    OAuthService,
    FacebookService,
    PinterestService,
    YouTubeService,
    LinkedInService,
    TikTokService,
    TikTokQuotaService,
    YoutubeAuditGateService,
    RedisClientProvider,
    RedisClientCloser,
    TwitterService,
    InstagramService,
    ThreadsService,
    BlueskyService,
    MastodonService,
    MentionLookupService,
    GoogleOauthRevokeService,
    YoutubeDataDeletionService,
    GoogleDriveService,
    GooglePhotosService,
    GoogleCalendarService,
    OutlookCalendarService,
    OneDriveService,
    DropboxService,
    UnsplashService,
    RedditService,
    SlackService,
    TelegramService,
    TelegramConnectService,
    WhatsAppService,
    WhatsAppOnboardingService,
    WhatsAppLaunch,
    WhatsAppLaunchGuard,
    DiscordService,
    DiscordGatewayService,
    TokenRefreshProcessor,
    TokenRefreshScheduler,
    RefreshTokenExpiryScheduler,
    // Instagram and Threads have no refresh token: their 60-day access token
    // is RENEWED instead, which nothing did before.
    LongLivedTokenScheduler,
    YoutubeAuthorizationCheckScheduler,
    MetaAdsClient,
    AdAccountsService,
    BoostPostService,
    LeadFormService,
    LeadCampaignService,
    LeadIntakeService,
    LeadIntakeProcessor,
    CoexistenceStateRepository,
    CoexistenceSyncService,
    CoexistenceSyncProcessor,
    WhatsAppAccountUpdateService,
  ],
  exports: [
    ChannelService,
    // Maestro's integrations tool disconnects an integration.
    ChannelDisconnectService,
    CoexistenceStateRepository,
    WhatsAppAccountUpdateService,
    OAuthService,
    FacebookService,
    PinterestService,
    YouTubeService,
    LinkedInService,
    TikTokService,
    TikTokQuotaService,
    YoutubeAuditGateService,
    TwitterService,
    InstagramService,
    ThreadsService,
    BlueskyService,
    MastodonService,
    GoogleOauthRevokeService,
    GoogleDriveService,
    GooglePhotosService,
    GoogleCalendarService,
    OutlookCalendarService,
    OneDriveService,
    DropboxService,
    UnsplashService,
    RedditService,
    SlackService,
    TelegramService,
    WhatsAppService,
    WhatsAppLaunch,
    WhatsAppLaunchGuard,
    DiscordService,
    MetaAdsClient,
    AdAccountsService,
    BoostPostService,
    LeadFormService,
    LeadCampaignService,
    LeadIntakeService,
    // Maestro's channel tools call the services the REST routes call.
    ChannelPauseService,
    ChannelSettingsService,
    ChannelDisconnectService,
    ConnectLinksService,
    YoutubeDataDeletionService,
  ],
})
export class ChannelsModule {}
