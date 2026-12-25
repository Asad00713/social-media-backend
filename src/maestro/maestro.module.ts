import { Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { FaviconController } from './favicon/favicon.controller';
import { FaviconService } from './favicon/favicon.service';
import type { Provider } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { closeRedisConnection } from '../common/redis-connection-closer';
import { BullModule } from '@nestjs/bullmq';
import { QUEUES } from '../queue/queue.module';
import { UsersModule } from '../users/users.module';
import { WorkspaceModule } from '../workspace/workspace.module';
import { AiModule } from '../ai/ai.module';
// generate_image. Imports AiModule + MediaLibraryModule + BrandKitModule, none
// of which imports Maestro, so no cycle.
import { ImageGenerationModule } from '../ai/image-generation/image-generation.module';
// PostsModule exports PostService (publish/list drafts). It owns the heavy
// publish graph (BullMQ, publishers, channels) — import it rather than
// re-providing those deps.
import { PostsModule } from '../posts/posts.module';
// InboxModule exports InboxService — used so Maestro's DMs persist to the inbox
// (sent via the same path as a manual reply, fromMe=true).
import { InboxModule } from '../inbox/inbox.module';
import { ChannelsModule } from '../channels/channels.module';
// CampaignsModule exports CampaignsService — for the campaign read tools. Like
// ChannelsModule it owns DB and queue dependencies, so it comes in as a module
// import rather than a directly-provided service. It does not import Maestro,
// so no forwardRef is needed.
import { CampaignsModule } from '../campaigns/campaigns.module';
import { MediaLibraryModule } from '../media-library/media-library.module';
import { WorkspaceMembersModule } from '../workspace-members/workspace-members.module';
import { MentionSearchService } from './services/mention-search.service';
// DripModule exports DripService — for the planner tools, which merge drip
// campaign posts with normal posts the way the Planner screen does.
import { DripModule } from '../drips/drip.module';
// BillingModule exports SubscriptionLookupService — the plan source the tool
// feature gates share with PlanFeatureGuard. InboxModule already imports it
// plainly (nothing in billing imports Maestro's chain), so no cycle.
import { BillingModule } from '../billing/billing.module';
import { MaestroToolFeatures } from './tools/tool-features.service';
// Library, brand, home, insights and reports tools (parity phase 3). None of
// these modules imports Maestro's chain, so plain imports, no forwardRef.
import { MediaSourcesModule } from '../media-sources/media-sources.module';
import { BrandVoiceModule } from '../brand-voice/brand-voice.module';
import { BrandKitModule } from '../brand-kit/brand-kit.module';
import { HomeModule } from '../home/home.module';
import { FirstWeekModule } from '../first-week/first-week.module';
import { InsightsModule } from '../insights/insights.module';
// The composer's draft/schedule/publish/approval services and the Planner's
// queue + best times, for compose_post / manage_post / get_posting_slots
// (ComposerModule / PlannerModule are imported below with the team-work tools).
import { MaestroComposeDeps } from './tools/compose.deps';
import { MaestroInboxActionServices } from './tools/inbox-actions.deps';
// Workspace, team, notifications, account, billing, integrations and help
// tools (parity phase 5). None of these modules imports Maestro's chain.
import { NotificationsModule } from '../notifications/notifications.module';
import { NotificationPreferencesModule } from '../notification-preferences/notification-preferences.module';
import { MarketingModule } from '../marketing/marketing.module';
import { CalendarSyncModule } from '../calendar-sync/calendar-sync.module';
import { FeedbackModule } from '../feedback/feedback.module';
import { EmailModule } from '../email/email.module';
import { MaestroAccountToolServices } from './tools/account-tool-services';
import { MaestroController } from './maestro.controller';
import { MaestroLaunch, MaestroLaunchGuard } from './maestro-launch';
import { MaestroService } from './services/maestro.service';
import { MaestroKeyService } from './services/maestro-key.service';
// Closes turns abandoned by a crash or a deploy. MUST stay in `providers`
// below: a cron service the container never builds never runs, and its own
// unit tests cannot show that (BE#264 lost `workspacePurge` exactly this way).
import { StrandedTurnSweeperService } from './services/stranded-turn-sweeper.service';
import { ClaudeAgentSdkRuntime } from './runtime/claude-agent-sdk.runtime';
import { MessagesApiRuntime } from './runtime/messages-api.runtime';
import { AgentRuntimeSelector } from './runtime/runtime-selector';
// Reuse the existing chatbot conversation persistence (same DB tables).
// ConversationService + TokenTrackingService only depend on the global DRIZZLE provider.
import { ConversationService } from '../chatbot/services/conversation.service';
import { TokenTrackingService } from '../chatbot/services/token-tracking.service';
// Stock-media providers — both are dependency-free (config via env), so we
// provide them directly instead of importing their (heavier) home modules.
import { PexelsService } from '../pexels/pexels.service';
import { UnsplashService } from '../channels/services/unsplash.service';
// Discord REST client — stateless, env-config only (shared bot token), so it's
// safe to provide directly without pulling in the heavier ChannelsModule graph.
import { DiscordService } from '../channels/services/discord.service';
// Slack REST client — stateless, env-config only (per-workspace bot tokens are
// resolved + decrypted via InboxService). Provided directly like DiscordService.
import { SlackService } from '../channels/services/slack.service';
// Cloudflare R2 — S3-compatible, env-config only. Provided directly (it only
// needs ConfigService) so chat attachments can get presigned upload URLs
// without importing the heavier MediaModule graph.
import { CloudflareR2Service } from '../media/cloudflare-r2.service';
// Telegram REST client — env-config only (ConfigService); provided directly like
// DiscordService/SlackService to avoid pulling in the heavier ChannelsModule.
import { TelegramService } from '../channels/services/telegram.service';
// WhatsApp REST client — stateless (no constructor deps); provided directly so
// the bridge processor can reply on the central Maestro number.
import { WhatsAppService } from '../channels/services/whatsapp.service';
// Maestro bridge (talk to Maestro from external channels). Providers declared
// here directly so the processor can use MaestroService without a forwardRef.
import { BridgeLinkService } from './bridge/services/bridge-link.service';
import { BridgeService } from './bridge/services/bridge.service';
import { MaestroBridgeProcessor } from './bridge/processors/maestro-bridge.processor';
// Maestro on WhatsApp through the user's OWN WhatsApp agent (WhatsApp Agent
// Platform, "Third-Party Agents"): a long-poll supervisor (worker role only)
// feeds MAESTRO_BRIDGE; the processor answers through the agent transport.
// Independent of the Cloud API WhatsApp path above, which stays as it is.
import { WhatsAppAgentApiClient } from './bridge/whatsapp-agent/agent-api.client';
import {
  RedisAgentCoordinationStore,
  WA_AGENT_REDIS,
  WA_AGENT_STORE_TOKEN,
  type AgentCoordinationStore,
} from './bridge/whatsapp-agent/agent-coordination.store';
import { AgentSendLimiter } from './bridge/whatsapp-agent/agent-send-limiter';
import { AgentPollerSupervisor } from './bridge/whatsapp-agent/agent-poller.supervisor';
import { WhatsAppAgentRepository } from './bridge/whatsapp-agent/whatsapp-agent.repository';
import { WhatsAppAgentService } from './bridge/whatsapp-agent/whatsapp-agent.service';
import { WhatsAppAgentMediaService } from './bridge/whatsapp-agent/agent-media.service';
import {
  WA_AGENT_LIMITER,
  WhatsAppAgentTransport,
} from './bridge/whatsapp-agent/whatsapp-agent.transport';
// Versions, team comments, planner notes and approvals tools, and the compose
// tools. None of these modules imports Maestro, so no cycle.
import { ComposerModule } from '../posts/composer/composer.module';
import { PostCommentsModule } from '../post-comments/post-comments.module';
import { PlannerModule } from '../planner/planner.module';
import { MaestroCollabServices } from './tools/post-collab.shared';
// Channel management, connect links, Discord inbox channels and WhatsApp
// templates (parity phase 6). Neither module imports Maestro, so no cycle.
import { AnalyticsModule } from '../channels/analytics/analytics.module';
import { WhatsAppTemplatesModule } from '../whatsapp-templates/whatsapp-templates.module';
import { MaestroChannelAdminServices } from './tools/channel-admin.shared';
import { MaestroQueueController } from './maestro-queue.controller';
import { MaestroQueueService } from './services/maestro-queue.service';
import { QueuedMessageTriageService } from './services/queued-message-triage';

/**
 * Its own Redis client for the poll leases and the send limiter, like
 * `CronLockRedisProvider`: BullMQ holds its own connection, and
 * `enableOfflineQueue: false` makes a command fail fast while disconnected
 * instead of hanging a poll loop (every call is also time-bounded).
 */
const WhatsAppAgentRedisProvider: Provider = {
  provide: WA_AGENT_REDIS,
  inject: [ConfigService],
  useFactory: (config: ConfigService) =>
    new Redis({
      host: config.get<string>('REDIS_HOST', 'localhost'),
      port: config.get<number>('REDIS_PORT', 6379),
      password: config.get<string>('REDIS_PASSWORD', ''),
      ...(config.get<string>('REDIS_TLS') === 'true' && { tls: {} }),
      maxRetriesPerRequest: null,
      enableOfflineQueue: false,
    }),
};

/** A factory's client gets no lifecycle hooks: close it on shutdown. Runs
 *  after the supervisor's beforeApplicationShutdown has released its leases. */
class WhatsAppAgentRedisCloser implements OnApplicationShutdown {
  constructor(@Inject(WA_AGENT_REDIS) private readonly redis: Redis) {}

  async onApplicationShutdown(): Promise<void> {
    await closeRedisConnection(this.redis);
  }
}

const WHATSAPP_AGENT_PROVIDERS: Provider[] = [
  WhatsAppAgentRedisProvider,
  WhatsAppAgentRedisCloser,
  {
    provide: WA_AGENT_STORE_TOKEN,
    inject: [WA_AGENT_REDIS],
    useFactory: (redis: Redis) => new RedisAgentCoordinationStore(redis),
  },
  {
    provide: WA_AGENT_LIMITER,
    inject: [WA_AGENT_STORE_TOKEN],
    useFactory: (store: AgentCoordinationStore) => new AgentSendLimiter(store),
  },
  {
    provide: WhatsAppAgentApiClient,
    inject: [ConfigService],
    // MAESTRO_WA_AGENT_API_BASE: unset = https://api.whatsapp.com/agent/v1.
    useFactory: (config: ConfigService) =>
      new WhatsAppAgentApiClient({
        baseUrl: config.get<string>('MAESTRO_WA_AGENT_API_BASE') || undefined,
      }),
  },
  WhatsAppAgentRepository,
  WhatsAppAgentTransport,
  WhatsAppAgentService,
  // Inbound files: fetch, store in R2, transcribe voice notes.
  WhatsAppAgentMediaService,
  // Polls only where queues run (ROLE all / worker); checks the role itself.
  AgentPollerSupervisor,
];

@Module({
  imports: [
    ConfigModule,
    UsersModule,
    WorkspaceModule,
    AiModule,
    ImageGenerationModule,
    PostsModule,
    InboxModule,
    // For the channel read tools. Unlike the stateless REST clients above,
    // ChannelService owns DB + queue dependencies, so it cannot be provided
    // directly — the module import is the right call here. ChannelsModule does
    // not import Maestro, so no forwardRef is needed.
    ChannelsModule,
    CampaignsModule,
    // For the library read tools (the workspace's OWN saved media, templates,
    // snippets and links -- distinct from the stock search in media.tools.ts).
    MediaLibraryModule,
    // For the composer's @-mention picker (workspace roster).
    WorkspaceMembersModule,
    DripModule,
    BillingModule,
    MediaSourcesModule,
    BrandVoiceModule,
    BrandKitModule,
    HomeModule,
    FirstWeekModule,
    InsightsModule,
    // Parity phase 5.
    NotificationsModule,
    NotificationPreferencesModule,
    MarketingModule,
    CalendarSyncModule,
    FeedbackModule,
    EmailModule,
    BullModule.registerQueue({ name: QUEUES.MAESTRO_BRIDGE }),
    ComposerModule,
    PostCommentsModule,
    PlannerModule,
    AnalyticsModule,
    // whatsapp_templates, and the template picker behind
    // whatsapp_template_send.
    WhatsAppTemplatesModule,
  ],
  controllers: [MaestroController, MaestroQueueController, FaviconController],
  providers: [
    FaviconService,
    // The launch switch (MAESTRO_ENABLED + MAESTRO_TESTER_EMAILS) -- read by
    // the controller guard and the bridge processor. See maestro-launch.ts.
    MaestroLaunch,
    MaestroLaunchGuard,
    MaestroService,
    // Messages typed while a turn runs. On the shared REDIS_CLIENT that
    // AnalyticsModule exports (and closes on shutdown).
    MaestroQueueService,
    // Steer-or-separate judge for those messages (Haiku, ClaudeTextService
    // from AiModule).
    QueuedMessageTriageService,
    // Plan + launch gates for tools (SubscriptionLookupService from
    // BillingModule, WhatsAppLaunch from ChannelsModule).
    MaestroToolFeatures,
    MaestroCollabServices,
    MaestroComposeDeps,
    // The inbox / contacts / WhatsApp action tools' services, in one provider.
    MaestroInboxActionServices,
    // The parity phase 5 tools' services, as one MaestroService dependency.
    MaestroAccountToolServices,
    MaestroChannelAdminServices,
    MentionSearchService,
    MaestroKeyService,
    StrandedTurnSweeperService,
    ClaudeAgentSdkRuntime,
    MessagesApiRuntime,
    AgentRuntimeSelector,
    ConversationService,
    TokenTrackingService,
    PexelsService,
    UnsplashService,
    DiscordService,
    SlackService,
    CloudflareR2Service,
    TelegramService,
    WhatsAppService,
    BridgeLinkService,
    BridgeService,
    MaestroBridgeProcessor,
    ...WHATSAPP_AGENT_PROVIDERS,
  ],
})
export class MaestroModule {}
