import { Module, forwardRef } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { InboxController } from './inbox.controller';
import { InboxAdminController } from './inbox-admin.controller';
import { WebhooksController } from '../channels/webhooks.controller';
import { InboxService } from './inbox.service';
import { InboxSettingsController } from './conversations/inbox-settings.controller';
import { InboxSettingsService } from './conversations/services/inbox-settings.service';
import { ConversationPresenter } from './conversations/services/conversation-presenter.service';
import { ConversationSyncService } from './conversations/services/conversation-sync.service';
import {
  ConversationResyncProcessor,
  ConversationResyncService,
} from './conversations/services/conversation-resync.service';
import { InboxNotifyService } from './conversations/services/inbox-notify.service';
import { InboxRealtimeService } from './conversations/services/inbox-realtime.service';
import { InboxDispatcher } from './services/inbox-dispatcher.service';
import { BlueskyInboxAdapter } from './adapters/bluesky-inbox.adapter';
import { MastodonInboxAdapter } from './adapters/mastodon-inbox.adapter';
import { YoutubeInboxAdapter } from './adapters/youtube-inbox.adapter';
import { FacebookInboxAdapter } from './adapters/facebook-inbox.adapter';
import { InstagramInboxAdapter } from './adapters/instagram-inbox.adapter';
import { ThreadsInboxAdapter } from './adapters/threads-inbox.adapter';
import { FacebookDmAdapter } from './adapters/facebook-dm.adapter';
import { InstagramDmAdapter } from './adapters/instagram-dm.adapter';
import { BlueskyDmAdapter } from './adapters/bluesky-dm.adapter';
import { MastodonDmAdapter } from './adapters/mastodon-dm.adapter';
import { SlackDmAdapter } from './adapters/slack-dm.adapter';
import { TelegramDmAdapter } from './adapters/telegram-dm.adapter';
import { DiscordDmAdapter } from './adapters/discord-dm.adapter';
import { WhatsAppDmAdapter } from './adapters/whatsapp-dm.adapter';
import { WhatsAppService } from '../channels/services/whatsapp.service';
import { SlackIngestProcessor } from './processors/slack-ingest.processor';
import { TelegramIngestProcessor } from './processors/telegram-ingest.processor';
import { DiscordIngestProcessor } from './processors/discord-ingest.processor';
import { WhatsAppIngestProcessor } from './processors/whatsapp-ingest.processor';
import { WhatsAppHistoryProcessor } from './processors/whatsapp-history.processor';
import { MetaMediaRehostProcessor } from './processors/meta-media-rehost.processor';
import { MetaDmMediaService } from './services/meta-dm-media.service';
import { AvatarRehostService } from './services/avatar-rehost.service';
import { AvatarBackfillService } from './services/avatar-backfill.service';
import { WhatsAppIngestService } from './services/whatsapp-ingest.service';
import { WhatsAppMediaRehostService } from './services/whatsapp-media-rehost.service';
import { WhatsAppMessageEditsService } from './services/whatsapp-message-edits.service';
import { WhatsAppEchoIngestService } from './services/whatsapp-echo-ingest.service';
import { WhatsAppContactsIngestService } from './services/whatsapp-contacts-ingest.service';
import { WhatsAppHistoryIngestService } from './services/whatsapp-history-ingest.service';
import { WhatsAppContactsRepository } from './repositories/whatsapp-contacts.repository';
import { WhatsAppContactConsentsRepository } from './repositories/whatsapp-contact-consents.repository';
import { WhatsAppNewMessageController } from './whatsapp-new-message/whatsapp-new-message.controller';
import { WhatsAppNewMessageService } from './whatsapp-new-message/whatsapp-new-message.service';
import { InboxContactsController } from './contacts/inbox-contacts.controller';
import { ContactsService } from './contacts/contacts.service';
import { CommentActionsService } from './conversations/services/comment-actions.service';
import { ContactsReadService } from './contacts/contacts-read.service';
import { ContactImportsService } from './contacts/contact-imports.service';
import { KnownPeopleSyncService } from './contacts/known-people-sync.service';
import { WhatsAppCampaignMessagesService } from './services/whatsapp-campaign-messages.service';
import { WhatsAppDeliveryStatusService } from './services/whatsapp-delivery-status.service';
import { InboxReactionsService } from './services/inbox-reactions.service';
import { InboxPollProcessor } from './processors/inbox-poll.processor';
import { InboxPollScheduler } from './schedulers/inbox-poll.scheduler';
import { ScheduledInboxProcessor } from './processors/scheduled-inbox.processor';
import { ScheduledMessagesService } from './services/scheduled-messages.service';
import { SlackBackfillService } from './services/slack-backfill.service';
import { YoutubeInboxBudgetService } from './services/youtube-inbox-budget.service';
import { NonCommentableMediaService } from './services/non-commentable-media.service';
import { YoutubeRetentionService } from './services/youtube-retention.service';
import { YoutubeRetentionScheduler } from './schedulers/youtube-retention.scheduler';
import {
  RedisClientProvider,
  RedisClientCloser,
} from '../channels/analytics/redis-client.provider';
import { ChannelsModule } from '../channels/channels.module';
import { MediaModule } from '../media/media.module';
import { CalendarSyncModule } from '../calendar-sync/calendar-sync.module';
import { WhatsAppTemplatesModule } from '../whatsapp-templates/whatsapp-templates.module';
import { QUEUES } from '../queue/queue.module';
import { WorkspaceRoleModule } from '../workspace-members/workspace-role.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { EmailModule } from '../email/email.module';
import { NotificationPreferencesModule } from '../notification-preferences/notification-preferences.module';
import {
  CONVERSATION_API_CONTROLLERS,
  CONVERSATION_API_EXPORTS,
  CONVERSATION_API_PROVIDERS,
} from './conversations/conversation-api.providers';
import {
  MESSAGING_CONTROLLERS,
  MESSAGING_PROVIDERS,
} from './conversations/messaging.providers';
import { BillingModule } from '../billing/billing.module';

@Module({
  // ChannelsModule exposes platform services + ChannelService (token decrypt/refresh).
  // BullModule.registerQueue() is needed locally so this module can inject the
  // INBOX_POLLING queue token; the queue itself is configured once in QueueModule.
  imports: [
    // PlanFeatureGuard (on this module's controllers) needs
    // SubscriptionLookupService. Plain import, not forwardRef:
    // nothing in billing imports this module's chain, so no cycle.
    BillingModule,
    WorkspaceRoleModule,
    // Bell + email notifications (InboxNotifyService). NotificationsModule is
    // global but imports ChannelsModule, which forwardRefs back here.
    forwardRef(() => NotificationsModule),
    EmailModule,
    // The email preference is read before the throttle claim.
    NotificationPreferencesModule,
    forwardRef(() => ChannelsModule),
    MediaModule,
    // Circular by design: scheduled messages push to calendars
    // (CalendarPushSyncService) and calendars write back to scheduled messages
    // (CalendarPullSyncService → ScheduledMessagesService). Same shape as
    // PostsModule ↔ CalendarSyncModule.
    forwardRef(() => CalendarSyncModule),
    // WebhooksController (registered below) needs WhatsAppTemplatesService.
    // WhatsAppTemplatesModule imports ChannelsModule, which forwardRef's this
    // module back → forwardRef on this edge too, same pattern as ChannelsModule.
    forwardRef(() => WhatsAppTemplatesModule),
    BullModule.registerQueue(
      { name: QUEUES.INBOX_POLLING },
      { name: QUEUES.SCHEDULED_INBOX },
      { name: QUEUES.LEAD_INTAKE },
      { name: QUEUES.SLACK_INGEST },
      { name: QUEUES.TELEGRAM_INGEST },
      { name: QUEUES.DISCORD_INGEST },
      { name: QUEUES.WHATSAPP_INGEST },
      { name: QUEUES.WHATSAPP_HISTORY },
      { name: QUEUES.MAESTRO_BRIDGE },
      { name: QUEUES.INBOX_LATER },
      { name: QUEUES.INBOX_RESYNC },
      { name: QUEUES.META_DM_MEDIA },
      { name: QUEUES.WHATSAPP_CAMPAIGN_SIGNALS },
    ),
  ],
  controllers: [
    InboxController,
    InboxAdminController,
    InboxSettingsController,
    WebhooksController,
    WhatsAppNewMessageController,
    InboxContactsController,
    ...CONVERSATION_API_CONTROLLERS,
    ...MESSAGING_CONTROLLERS,
  ],
  providers: [
    InboxService,
    InboxSettingsService,
    ConversationPresenter,
    ConversationSyncService,
    ConversationResyncService,
    ConversationResyncProcessor,
    InboxRealtimeService,
    InboxNotifyService,
    InboxDispatcher,
    BlueskyInboxAdapter,
    MastodonInboxAdapter,
    YoutubeInboxAdapter,
    FacebookInboxAdapter,
    InstagramInboxAdapter,
    ThreadsInboxAdapter,
    FacebookDmAdapter,
    InstagramDmAdapter,
    BlueskyDmAdapter,
    MastodonDmAdapter,
    SlackDmAdapter,
    TelegramDmAdapter,
    DiscordDmAdapter,
    WhatsAppDmAdapter,
    WhatsAppService,
    SlackIngestProcessor,
    TelegramIngestProcessor,
    DiscordIngestProcessor,
    WhatsAppIngestService,
    WhatsAppMediaRehostService,
    MetaDmMediaService,
    MetaMediaRehostProcessor,
    AvatarRehostService,
    AvatarBackfillService,
    WhatsAppMessageEditsService,
    WhatsAppEchoIngestService,
    WhatsAppContactsIngestService,
    WhatsAppHistoryIngestService,
    WhatsAppContactsRepository,
    WhatsAppContactConsentsRepository,
    WhatsAppNewMessageService,
    ContactsService,
    ContactsReadService,
    ContactImportsService,
    KnownPeopleSyncService,
    WhatsAppDeliveryStatusService,
    WhatsAppCampaignMessagesService,
    InboxReactionsService,
    WhatsAppIngestProcessor,
    WhatsAppHistoryProcessor,
    InboxPollProcessor,
    InboxPollScheduler,
    ScheduledMessagesService,
    ScheduledInboxProcessor,
    SlackBackfillService,
    YoutubeInboxBudgetService,
    NonCommentableMediaService,
    YoutubeRetentionService,
    YoutubeRetentionScheduler,
    RedisClientProvider,
    RedisClientCloser,
    ...CONVERSATION_API_PROVIDERS,
    ...MESSAGING_PROVIDERS,
  ],
  exports: [
    InboxService,
    InboxReactionsService,
    ConversationSyncService,
    ConversationResyncService,
    InboxNotifyService,
    InboxDispatcher,
    ScheduledMessagesService,
    SlackBackfillService,
    WhatsAppNewMessageService,
    ...CONVERSATION_API_EXPORTS,
    // Maestro's inbox action tools call the same services as these routes.
    InboxSettingsService,
    CommentActionsService,
    ContactsService,
    WhatsAppCampaignMessagesService,
    ContactsReadService,
  ],
})
export class InboxModule {}
