import type { PublishErrorCode } from '../../posts/composer/types/draft.types';
import type { ApprovalPolicy } from '../../drizzle/schema/workspace.schema';
import type {
  PlatformState,
  PlatformStatusReason,
} from '../../drizzle/schema/platform-status.schema';
import type {
  ComposerPublishStateChangedPayload,
  ComposerDraftStatusChangedPayload,
} from './composer-events.types';
import type {
  ConversationCountsChangedEvent,
  ConversationRemovedEvent,
  ConversationsChangedEvent,
  ConversationUpsertedEvent,
  TimelineAppendedEvent,
  TypingEvent,
} from '../../inbox/conversations/dto/contract';

export type AnalyticsEventName =
  | 'channel.snapshot.updated'
  | 'post.metrics.updated'
  | 'channel.sync.state.changed'
  | 'composer.publish.state.changed'
  | 'composer.draft.status.changed'
  | 'post.status.changed'
  | 'approval.changed'
  | 'approval.policy_changed'
  | 'inbox.item.created'
  | 'inbox.item.updated'
  | 'inbox.counts.changed'
  | 'inbox.conversation.upserted'
  | 'inbox.conversation.removed'
  | 'inbox.conversation.counts.changed'
  | 'inbox.conversations.changed'
  | 'inbox.timeline.appended'
  | 'inbox.typing'
  | 'scheduled.message.created'
  | 'scheduled.message.updated'
  | 'scheduled.message.cancelled'
  | 'scheduled.message.sent'
  | 'scheduled.message.failed'
  | 'ad_account.connected'
  | 'ad.status.changed'
  | 'ad.insights.updated'
  | 'lead.created'
  | 'lead.delivered'
  | 'maestro.bridge.message'
  | 'calendar.external.changed'
  | 'platform.status.changed';

export interface ChannelSnapshotUpdatedPayload {
  workspaceId: string;
  channelId: number;
  platform: string;
  snapshotDate: string;
  followersCount: number | null;
  totalPostsCount: number | null;
  platformMetrics: Record<string, unknown>;
  fetchedAt: string;
}

export interface PostMetricsUpdatedPayload {
  workspaceId: string;
  channelId: number;
  postId: string;
  ageBucket: string;
  likesCount: number | null;
  commentsCount: number | null;
  sharesCount: number | null;
  impressionsCount: number | null;
  fetchedAt: string;
}

export interface ChannelSyncStateChangedPayload {
  workspaceId: string;
  channelId: number;
  status: 'healthy' | 'catching_up' | 'rate_limited' | 'failing' | 'paused';
  lastSyncedAt: string | null;
  consecutiveFailures: number;
}

export type PostLifecycleStatus =
  | 'draft'
  | 'scheduled'
  | 'publishing'
  | 'published'
  | 'failed'
  | 'partially_published';

export interface PostStatusChangedTarget {
  channelId: string;
  platform: string;
  status: PostLifecycleStatus;
  platformPostId?: string;
  platformPostUrl?: string;
  publishedAt?: string;
  errorMessage?: string;
  /** Why a failed target failed, in one coarse code (absent otherwise). */
  errorCode?: PublishErrorCode;
}

/**
 * Whether a person is waiting on the publish: 'publish_now' (they pressed
 * it and see the outcome there) or 'scheduled' (it ran on its own - a
 * scheduled time, a resumed channel, a drip occurrence).
 */
export type PublishTrigger = 'scheduled' | 'publish_now';

/**
 * A draft's approval moved: requested, approved, sent back, or switched
 * off. Carries no content, only enough for a board, a composer or a planner
 * to refetch the one draft.
 */
export interface ApprovalChangedPayload {
  workspaceId: string;
  postId: string;
  /** `none` means approval was switched off. */
  state: 'pending' | 'approved' | 'rejected' | 'none';
  /** True when approving also put the draft in the queue. */
  scheduled: boolean;
  actorId: string;
  at: string;
}

/**
 * The workspace approval policy was changed in Settings. Sent once, after
 * the save commits, and only when the policy actually moved, so every open
 * tab can switch its approval surfaces on or off and refetch (a switch to
 * `none` has just cleared every request; nothing is sent per post).
 */
export interface ApprovalPolicyChangedPayload {
  workspaceId: string;
  /** The policy now in force. */
  policy: ApprovalPolicy;
  /** Posts whose approval request the switch removed; 0 unless `none`. */
  clearedApprovals: number;
  /** Who saved it; null only for a save made without a caller. */
  actorId: string | null;
  at: string;
}

export interface PostStatusChangedPayload {
  workspaceId: string;
  postId: string;
  previousStatus: PostLifecycleStatus;
  status: PostLifecycleStatus;
  targets: PostStatusChangedTarget[];
  publishedAt: string | null;
  lastError: string | null;
  updatedAt: string;
  triggeredBy: 'user' | 'scheduler';
  triggeredByUserId: string | null;
  /**
   * The post's author. A failed scheduled publish is told to them, not to
   * everyone in the workspace; `triggeredByUserId` is whoever pressed
   * Publish now, which on a retry is not always the author.
   */
  authorId: string | null;
  trigger: PublishTrigger;
  /**
   * On the outcome of a publish run only: the channel ids that run attempted.
   * A failed target outside it is an old failure carried over (a resume of a
   * paused channel leaves it alone) and is not news. Absent on other events.
   */
  attemptedChannelIds?: string[];
}

export type InboxItemType = 'comment' | 'dm' | 'mention';
export type InboxItemStatus = 'unread' | 'needs_reply' | 'replied' | 'done';

export interface InboxItemEventBase {
  id: string;
  workspaceId: string;
  channelId: number;
  platform: string;
  type: InboxItemType;
  platformItemId: string;
  platformParentId: string | null;
  platformPostId: string | null;
  /** Populated for DMs only — `<pageId>:<otherPartyPsid>` style. Null for comments. */
  conversationId?: string | null;
  authorHandle: string | null;
  authorDisplayName: string | null;
  authorAvatarUrl: string | null;
  text: string | null;
  status: InboxItemStatus;
  fromMe: boolean;
  platformCreatedAt: string;
}

export interface InboxItemCreatedPayload extends InboxItemEventBase {}

export interface InboxItemUpdatedPayload {
  id: string;
  workspaceId: string;
  channelId: number;
  changes: Partial<{
    status: InboxItemStatus;
    repliedAt: string | null;
    repliedByUserId: string | null;
    /** Threads moderation (`manage_reply`) — reply hidden/unhidden state. */
    isHidden: boolean;
  }>;
}

export interface InboxCountsChangedPayload {
  workspaceId: string;
  perChannel: { channelId: number; comments: number; dms: number }[];
  smartFolders: {
    all: number;
    unread: number;
    needs_reply: number;
    done: number;
  };
}

export type ScheduledInboxLifecycleStatus =
  | 'pending'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'cancelled';

export interface ScheduledInboxEventBase {
  id: string;
  workspaceId: string;
  channelId: number;
  type: 'comment' | 'dm';
  threadKey: string;
  status: ScheduledInboxLifecycleStatus;
  scheduledAt: string;
  textPreview: string;
  targetLabel: string | null;
  parentItemId?: string | null;
  platformPostId?: string | null;
  conversationId?: string | null;
}

export interface ScheduledInboxCreatedPayload extends ScheduledInboxEventBase {}
export interface ScheduledInboxUpdatedPayload extends ScheduledInboxEventBase {}
export interface ScheduledInboxCancelledPayload {
  id: string;
  workspaceId: string;
  channelId: number;
  threadKey: string;
}
export interface ScheduledInboxSentPayload extends ScheduledInboxEventBase {
  inboxItemId: string | null;
}
export interface ScheduledInboxFailedPayload extends ScheduledInboxEventBase {
  errorMessage: string;
}

export interface AdAccountConnectedPayload {
  workspaceId: string;
  adAccountId: string;
  name: string;
  currency: string;
}

export interface AdStatusChangedPayload {
  workspaceId: string;
  campaignId: string;
  entity: 'campaign' | 'adset' | 'ad';
  status: 'ACTIVE' | 'PAUSED' | 'ARCHIVED';
}

export interface AdInsightsUpdatedPayload {
  workspaceId: string;
  campaignId: string;
  date: string;
}

export interface LeadCreatedPayload {
  workspaceId: string;
  leadId: string;
  leadFormId: string;
  capturedAt: string;
}

export interface LeadDeliveredPayload {
  workspaceId: string;
  leadId: string;
  destination: 'inbox' | 'email' | 'webhook';
  success: boolean;
  error?: string;
}

/** A Maestro turn arrived from an external bridge channel (Telegram/WhatsApp) —
 *  signals an open Maestro panel on the same conversation to refresh live. */
export interface MaestroBridgeMessagePayload {
  workspaceId: string;
  conversationId: string;
  channel: 'telegram' | 'whatsapp';
  /** `inbound` = the user's message just landed (carries its text so the panel
   *  shows it instantly + a thinking placeholder); `reply` = Maestro answered
   *  (panel re-syncs from the DB, dropping the placeholder). */
  phase: 'inbound' | 'reply';
  /** The user's message text — present on `inbound` only. */
  text?: string;
}

/**
 * A pull from a connected Google/Outlook calendar brought back changes — the
 * customer created, moved or deleted something on the provider's side, so an
 * open calendar view is now stale.
 *
 * Deliberately carries no event data. The calendar view is a windowed query and
 * the client already knows how to fetch its own window; all it needs is the
 * signal to go do it.
 */
export interface CalendarExternalChangedPayload {
  workspaceId: string;
  channelId: number;
  provider: 'google' | 'outlook';
  /** Counts, for diagnosing a chatty channel from the logs — not for rendering. */
  changed: number;
  deleted: number;
}

/**
 * A publishing platform's shown state changed (platform-status module).
 * Broadcast to every connected client: it carries no workspace data, and
 * each client knows which platforms its workspace uses.
 */
export interface PlatformStatusChangedPayload {
  platform: string;
  status: PlatformState;
  previousStatus: PlatformState;
  /** When it entered `status`. */
  since: string;
  reason: PlatformStatusReason | null;
  /** What it means for the customer's posts. */
  message: string;
  /** The incident that set this state, if one did. */
  incident: { id: string; title: string } | null;
}

export type AnalyticsEventPayloadMap = {
  'channel.snapshot.updated': ChannelSnapshotUpdatedPayload;
  'post.metrics.updated': PostMetricsUpdatedPayload;
  'channel.sync.state.changed': ChannelSyncStateChangedPayload;
  'composer.publish.state.changed': ComposerPublishStateChangedPayload;
  'composer.draft.status.changed': ComposerDraftStatusChangedPayload;
  'post.status.changed': PostStatusChangedPayload;
  'approval.changed': ApprovalChangedPayload;
  'approval.policy_changed': ApprovalPolicyChangedPayload;
  'inbox.item.created': InboxItemCreatedPayload;
  'inbox.item.updated': InboxItemUpdatedPayload;
  'inbox.counts.changed': InboxCountsChangedPayload;
  'inbox.conversation.upserted': ConversationUpsertedEvent;
  'inbox.conversation.removed': ConversationRemovedEvent;
  'inbox.conversation.counts.changed': ConversationCountsChangedEvent;
  'inbox.conversations.changed': ConversationsChangedEvent;
  'inbox.timeline.appended': TimelineAppendedEvent;
  'inbox.typing': TypingEvent;
  'scheduled.message.created': ScheduledInboxCreatedPayload;
  'scheduled.message.updated': ScheduledInboxUpdatedPayload;
  'scheduled.message.cancelled': ScheduledInboxCancelledPayload;
  'scheduled.message.sent': ScheduledInboxSentPayload;
  'scheduled.message.failed': ScheduledInboxFailedPayload;
  'ad_account.connected': AdAccountConnectedPayload;
  'ad.status.changed': AdStatusChangedPayload;
  'ad.insights.updated': AdInsightsUpdatedPayload;
  'lead.created': LeadCreatedPayload;
  'lead.delivered': LeadDeliveredPayload;
  'maestro.bridge.message': MaestroBridgeMessagePayload;
  'calendar.external.changed': CalendarExternalChangedPayload;
  'platform.status.changed': PlatformStatusChangedPayload;
};
