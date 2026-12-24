import { Module } from '@nestjs/common';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { AiUsageModule } from './ai-usage/ai-usage.module';
import { APP_GUARD } from '@nestjs/core';
import { SentryModule } from '@sentry/nestjs/setup';
import { ThrottlerModule } from '@nestjs/throttler';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { WorkspaceSuspendedGuard } from './auth/guards/workspace-suspended.guard';
import { SiteVerificationController } from './site-verification/site-verification.controller';
import { SocialMediaModule } from './social-media/social-media.module';
import { PostsModule } from './posts/posts.module';
import { PostCommentsModule } from './post-comments/post-comments.module';
import { PlannerModule } from './planner/planner.module';
import { AiModule } from './ai/ai.module';
import { AutocompleteModule } from './ai/autocomplete/autocomplete.module';
import { ConfigModule } from '@nestjs/config';
import { DrizzleModule } from './drizzle/drizzle.module';
import { UsersModule } from './users/users.module';
import { AuthModule } from './auth/auth.module';
import { WorkspaceModule } from './workspace/workspace.module';
import { WorkspaceMembersModule } from './workspace-members/workspace-members.module';
import { BillingModule } from './billing/billing.module';
import { StripeModule } from './stripe/stripe.module';
import { ChannelsModule } from './channels/channels.module';
import { MessagingOverviewModule } from './channels/messaging-overview/messaging-overview.module';
import { MediaModule } from './media/media.module';
import { DripModule } from './drips/drip.module';
import { FeedbackModule } from './feedback/feedback.module';
import { ContactModule } from './contact/contact.module';
import { NotificationsModule } from './notifications/notifications.module';
import { PexelsModule } from './pexels/pexels.module';
import { StockMediaModule } from './stock-media/stock-media.module';
import { CanvaModule } from './canva/canva.module';
import { MediaLibraryModule } from './media-library/media-library.module';
import { AdminModule } from './admin/admin.module';
import { LogsModule } from './logs/logs.module';
import { CommunityModule } from './community/community.module';
import { ChatbotModule } from './chatbot/chatbot.module';
import { MaestroModule } from './maestro/maestro.module';
import { ScheduleModule } from '@nestjs/schedule';
import { SchedulingModule } from './common/scheduling/scheduling.module';
import { ProcessRoleModule } from './common/process-role/process-role.module';
import { AnalyticsModule } from './channels/analytics/analytics.module';
import { RealtimeModule } from './realtime/realtime.module';
import { ComposerModule } from './posts/composer/composer.module';
import { InboxModule } from './inbox/inbox.module';
import { AdsModule } from './ads/ads.module';
import { MediaSourcesModule } from './media-sources/media-sources.module';
import { CalendarSyncModule } from './calendar-sync/calendar-sync.module';
import { CampaignsModule } from './campaigns/campaigns.module';
import { WhatsAppTemplatesModule } from './whatsapp-templates/whatsapp-templates.module';
import { WhatsAppCampaignsModule } from './whatsapp-campaigns/whatsapp-campaigns.module';
import { HomeModule } from './home/home.module';
import { FirstWeekModule } from './first-week/first-week.module';
import { InsightsModule } from './insights/insights.module';
import { ChannelPageModule } from './channels/channel-page/channel-page.module';
import { WorkspaceHubModule } from './workspace-hub/workspace-hub.module';
import { BrandKitModule } from './brand-kit/brand-kit.module';
import { BrandVoiceModule } from './brand-voice/brand-voice.module';
import { ShortLinksModule } from './short-links/short-links.module';
import { NotificationPreferencesModule } from './notification-preferences/notification-preferences.module';
import { PlatformStatusModule } from './platform-status/platform-status.module';
import { LabelsModule } from './labels/labels.module';
import { HealthModule } from './health/health.module';
import { MarketingModule } from './marketing/marketing.module';
import { BullBoardModule } from '@bull-board/nestjs';
import { ExpressAdapter } from '@bull-board/express';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { MetricsModule } from './common/metrics/metrics.module';
import { QUEUES } from './queue/queue.module';

@Module({
  imports: [
    // First import: Sentry's Nest integration wraps the modules that follow.
    SentryModule.forRoot(),
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    // In-process events. The AI meters emit `ai.credits.charged`;
    // AiUsageModule's alerts listen (audit #9, src/ai-usage/charge-events.ts).
    EventEmitterModule.forRoot(),
    AiUsageModule,
    // Registered with no global guard on purpose. Only routes carrying an
    // explicit @Throttle decorator are limited — turning this on for every
    // endpoint would silently start rejecting normal traffic on a platform
    // that has never had rate limiting and has not been measured for it.
    //
    // That measurement is now running: MetricsModule below counts requests per
    // workspace per minute and refuses nothing. The global guard waits on its
    // numbers (GET /admin/metrics/request-rate), so the limit is chosen from
    // this platform's own p99 rather than from a guess.
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100 }]),
    MetricsModule,
    ScheduleModule.forRoot(),
    // AFTER ScheduleModule on purpose: it wraps the cron jobs that module
    // registers so each tick runs on ONE process. Without it, splitting web
    // from worker makes all 28 crons fire twice — and the token-refresh
    // scheduler enqueues per channel with no jobId, so two concurrent
    // refreshes can race into a token the platform already invalidated.
    SchedulingModule,
    SocialMediaModule,
    DrizzleModule,
    StripeModule,
    UsersModule,
    AuthModule,
    WorkspaceModule,
    WorkspaceMembersModule,
    BillingModule,
    ChannelsModule,
    MessagingOverviewModule,
    PostsModule,
    PostCommentsModule,
    PlannerModule,
    MediaModule,
    MediaLibraryModule,
    AiModule,
    AutocompleteModule,
    DripModule,
    FeedbackModule,
    ContactModule,
    NotificationsModule,
    PexelsModule,
    StockMediaModule,
    CanvaModule,
    AdminModule,
    LogsModule,
    CommunityModule,
    ChatbotModule,
    MaestroModule,
    AnalyticsModule,
    RealtimeModule,
    ComposerModule,
    InboxModule,
    AdsModule,
    MediaSourcesModule,
    CalendarSyncModule,
    CampaignsModule,
    WhatsAppTemplatesModule,
    WhatsAppCampaignsModule,
    HomeModule,
    FirstWeekModule,
    InsightsModule,
    ChannelPageModule,
    WorkspaceHubModule,
    BrandKitModule,
    BrandVoiceModule,
    ShortLinksModule,
    NotificationPreferencesModule,
    PlatformStatusModule,
    LabelsModule,
    HealthModule,
    // Sender.net marketing contact sync (crons + MARKETING_SYNC worker).
    MarketingModule,
    BullBoardModule.forRoot({
      // Moved off '/admin/queues' so it stops swallowing the admin queue API,
      // which lives under that same prefix. Bull Board keeps its full job
      // inspector here, behind the basic-auth gate in main.ts; the admin
      // dashboard's own Jobs page reads the JWT-guarded /admin/queues routes.
      route: '/admin/bull-board',
      adapter: ExpressAdapter,
    }),
    BullBoardModule.forFeature(
      { name: QUEUES.POST_PUBLISHING, adapter: BullMQAdapter },
      { name: QUEUES.TOKEN_REFRESH, adapter: BullMQAdapter },
      { name: QUEUES.DRIP_CAMPAIGNS, adapter: BullMQAdapter },
      { name: QUEUES.CHANNEL_SNAPSHOTS, adapter: BullMQAdapter },
      { name: QUEUES.INBOX_POLLING, adapter: BullMQAdapter },
      { name: QUEUES.EMAIL, adapter: BullMQAdapter },
    ),
    // LAST on purpose: both of its gates read registries that the modules
    // above populate (BullMQ's WorkerHost providers, ScheduleModule's cron
    // jobs). Each gate logs the count it acted on, so a wrong order shows
    // up as a zero in the logs rather than as silent non-enforcement.
    ProcessRoleModule,
  ],
  controllers: [AppController, SiteVerificationController],
  providers: [
    AppService,
    // Global billing-suspension enforcement. A no-op for non-workspace routes
    // and for routes marked @SkipSuspendCheck() (billing); only blocks requests
    // to a workspace whose subscription is hard-suspended.
    { provide: APP_GUARD, useClass: WorkspaceSuspendedGuard },
  ],
})
export class AppModule {}
