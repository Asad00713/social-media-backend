import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { QUEUES } from '../queue/queue.module';
import { UsersModule } from '../users/users.module';
import { WorkspaceModule } from '../workspace/workspace.module';
import { AiModule } from '../ai/ai.module';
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
import { MaestroController } from './maestro.controller';
import { MaestroLaunch, MaestroLaunchGuard } from './maestro-launch';
import { MaestroService } from './services/maestro.service';
import { MaestroKeyService } from './services/maestro-key.service';
// Closes turns abandoned by a crash or a deploy. MUST stay in `providers`
// below: a cron service the container never builds never runs, and its own
// unit tests cannot show that (BE#264 lost `workspacePurge` exactly this way).
import { StrandedTurnSweeperService } from './services/stranded-turn-sweeper.service';
// Persists what each turn did (tools, duration, spend) to maestro_turn_traces.
import { TurnTraceService } from './services/turn-trace.service';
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

@Module({
  imports: [
    ConfigModule,
    UsersModule,
    WorkspaceModule,
    AiModule,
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
    BullModule.registerQueue({ name: QUEUES.MAESTRO_BRIDGE }),
  ],
  controllers: [MaestroController],
  providers: [
    // The launch switch (MAESTRO_ENABLED) -- read by the controller guard and
    // the bridge processor. See maestro-launch.ts.
    MaestroLaunch,
    MaestroLaunchGuard,
    MaestroService,
    MentionSearchService,
    MaestroKeyService,
    StrandedTurnSweeperService,
    TurnTraceService,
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
  ],
})
export class MaestroModule {}
