/**
 * Inbox API contract, copied from
 * socialmedia-frontend/docs/superpowers/specs/2026-10-26-inbox-api-contract.md.
 * Names and fields match the contract exactly. Types already declared by the
 * lifecycle / thread-key / undo / settings modules are re-exported, never
 * redeclared (D14, D15).
 */
import type { ConversationKind } from '../lib/thread-key';
import type { ConversationStatus } from '../lib/lifecycle';
import type { PatchConversationBody } from '../lib/undo';
import type { LaterPreset } from '../lib/later-presets';
import type { InboxSettings } from '../services/inbox-settings.service';
import type { TemplateCategory } from '../../../whatsapp-templates/types/template-spec.types';

export type { ConversationKind, ConversationStatus };
export type { PatchConversationBody };
export type { InboxSettings };
export { DEFAULT_INBOX_SETTINGS } from '../services/inbox-settings.service';

/** The Inbox tabs: All, Later and Scheduled (Done removed, 0111). */
export type InboxView = 'all' | 'later' | 'scheduled';
/**
 * @deprecated views of the frontend before Part 3, read as 'all' until it is
 * live everywhere.
 */
export const LEGACY_VIEWS = ['to_reply', 'done'] as const;
export type InboxType = 'all' | 'message' | 'comment' | 'mention'; // message = dm
export type InboxSort = 'newest' | 'oldest' | 'window'; // window = closing first
export type Platform =
  | 'facebook'
  | 'instagram'
  | 'threads'
  | 'youtube'
  | 'bluesky'
  | 'mastodon'
  | 'whatsapp'
  | 'telegram'
  | 'discord'
  | 'slack';

export interface UserRef {
  id: string;
  name: string;
  avatarUrl: string | null;
}

export interface ReplyWindow {
  closesAt: string | null; // null = no window on this platform
  state: 'none' | 'open' | 'closing' | 'closed'; // closing = under 1 hour left
}

/**
 * When not allowed: a set `reason` shows the action greyed with that reason;
 * no `reason` hides it.
 */
export interface ActionFlag {
  allowed: boolean;
  reason?: string;
}

/** What a reaction in the list row names: the emoji, and the message it was put on. */
export interface SnippetReaction {
  emoji: string;
  /** The reacted-to message's text ('' when it has none). */
  targetText: string;
  /** The reacted-to message's first attachment, for "Photo" and its icon when it has no text. */
  targetAttachment: Attachment['kind'] | null;
}

export interface CampaignRef {
  id: string;
  name: string;
}

export interface ConversationRow {
  id: string;
  kind: ConversationKind;
  threadKey: string;
  channelId: number;
  channelLabel: string;
  platform: Platform;
  status: ConversationStatus;
  title: string;
  avatarUrl: string | null;
  thumbnailUrl: string | null;
  snippet: {
    authorLabel: string | null;
    text: string;
    fromMe: boolean;
    /** Kind of the latest message's first attachment ("📷 Photo"). */
    attachment: Attachment['kind'] | null;
    /**
     * The latest reaction, when it is newer than the latest message (WhatsApp: "You reacted 😂 to: “…”"). Then
     * `fromMe` and `authorLabel` describe who reacted (`authorLabel` null: the row's title in a 1:1 chat; in a
     * group, the reactor is unknown (the frontend writes 'Someone')), and `text` repeats the reacted-to message's
     * text, for a client that does not know `reaction`.
     */
    reaction?: SnippetReaction;
  };
  /** The latest WhatsApp campaign that messaged this person; null for none. */
  campaign: CampaignRef | null;
  /** Several people in one conversation (today: a Discord server channel). */
  isGroup: boolean;
  unreadCount: number;
  lastMessageAt: string;
  assignee: UserRef | null;
  assignedBy: UserRef | null;
  assignedAt: string | null;
  laterUntil: string | null;
  laterUntilReply: boolean;
  /** @deprecated always null (Done removed, 0111); dropped once FE Part 3 is live. */
  doneBy: null;
  /** @deprecated always null (Done removed, 0111). */
  doneAt: null;
  /** @deprecated always null (Done removed, 0111). */
  doneVia: null;
  replyWindow: ReplyWindow;
  scheduled: {
    id: string;
    sendAt: string;
    by: UserRef | null;
    status: 'pending' | 'failed';
  } | null;
  contentRedacted: boolean;
}

export interface ListConversationsQuery {
  view: InboxView;
  type?: InboxType;
  q?: string;
  channelIds?: number[];
  assigned?: 'me' | 'unassigned';
  unread?: boolean;
  sort?: InboxSort;
  cursor?: string;
  limit?: number;
}

export interface ListConversationsResponse {
  rows: ConversationRow[];
  nextCursor: string | null;
  total: number;
}

export interface InboxCounts {
  /** Every conversation in All (not Later, not archived). */
  all: number;
  later: number;
  /** Conversations in All with an unread message: the Inbox badge. */
  unread: number;
  scheduled: number;
  answeredToday: { total: number; by: UserRef[] };
  /** @deprecated equals `unread`, for the frontend before Part 3. */
  toReply: number;
}

export interface CommentActions {
  reply: ActionFlag;
  like: ActionFlag;
  hide: ActionFlag;
  delete: ActionFlag;
  privateReply: ActionFlag;
}

export interface CommentNode {
  id: string;
  parentId: string | null;
  author: {
    handle: string;
    displayName: string | null;
    avatarUrl: string | null;
  };
  text: string;
  at: string;
  fromMe: boolean;
  sentBy: UserRef | null;
  unread: boolean;
  answered: boolean;
  isHidden: boolean;
  likeCount: number | null;
  likedByUs: boolean;
  contentRedacted: boolean;
  permalink: string | null;
  actions: CommentActions;
  replies: CommentNode[];
}

export interface MediaPlaceholder {
  kind: 'image' | 'video' | 'audio' | 'file' | null;
}

export interface Attachment {
  kind: 'image' | 'video' | 'audio' | 'voice' | 'file';
  url: string;
  contentType: string | null;
  thumbnailUrl: string | null;
  /** The file's original name. Absent on rows stored before it was kept. */
  name?: string | null;
  /** Bytes. Absent on rows stored before it was kept. */
  size?: number | null;
}

/**
 * A contact card sent or received in a DM (WhatsApp `contacts`, Telegram
 * `contact`). `name` is never blank; `phones` are digits with an optional
 * leading '+'; both lists may be empty.
 */
export interface ContactCard {
  name: string;
  phones: string[];
  emails: string[];
}

/** A location sent or received in a DM. `name` / `address` are null when not given. */
export interface SharedLocation {
  latitude: number;
  longitude: number;
  name: string | null;
  address: string | null;
}

export type TimelineEntry =
  | {
      kind: 'message';
      id: string;
      from: 'them' | 'me';
      author: {
        handle: string;
        displayName: string | null;
        avatarUrl: string | null;
      };
      text: string;
      at: string;
      attachments: Attachment[];
      sentBy: UserRef | null;
      canDelete: boolean;
      /** WhatsApp template messages: what was sent (spec 5.10). */
      template?: TimelineTemplate;
      /** The WhatsApp campaign that sent this message. */
      campaign?: CampaignRef;
      /** WhatsApp outbound messages: what WhatsApp said about it (spec 5.10). */
      delivery?: DeliveryInfo;
      /** Imported history whose media has not arrived (or never will). */
      mediaPlaceholder?: MediaPlaceholder;
      /** ISO time of the last WhatsApp edit of this message. */
      editedAt?: string;
      /** A contact card (WhatsApp, Telegram). Absent when none or malformed. */
      contact?: ContactCard;
      /** A shared location (WhatsApp, Telegram). Absent when none or malformed. */
      location?: SharedLocation;
      /**
       * Reactions on the message, one per emoji: ours first (`isMine`), then
       * by count. Absent when there are none.
       */
      reactions?: { emoji: string; count: number; isMine: boolean }[];
      /**
       * True on our own text-only message on a platform that edits
       * (Telegram, Discord, Mastodon, Slack), not deleted, with a platform
       * id, for a viewer who may reply. Absent otherwise.
       */
      canEdit?: boolean;
      /**
       * The message this one answers, when it is in the thread (Discord,
       * Telegram, Messenger, Instagram, WhatsApp reply); null when the
       * answered message is not there. Absent when the message answers
       * nothing, and on Slack and inbound Mastodon (their parent is the thread
       * root / the previous status, not a chosen reply); a Mastodon reply we
       * sent to a message we picked is quoted. `authorName` is never blank
       * ('You' for ours, else 'Someone' when nameless); `attachment` is the
       * kind of the answered message's first attachment (null when none or
       * deleted), so an image-only message can read "Photo". `thumbnailUrl`
       * is that attachment's picture: an image's url, a video's thumbnail
       * (null when it has none), null for anything else or a deleted message.
       */
      replyTo?: {
        authorName: string;
        text: string;
        attachment: 'image' | 'video' | 'audio' | 'voice' | 'file' | null;
        thumbnailUrl: string | null;
      } | null;
    }
  | {
      kind: 'note';
      id: string;
      author: UserRef;
      body: string;
      mentions: UserRef[];
      at: string;
      canDelete: boolean;
    }
  | {
      kind: 'scheduled';
      id: string;
      text: string;
      attachments: Attachment[];
      sendAt: string;
      by: UserRef | null;
      status: 'pending' | 'failed';
      error: string | null;
      /** The comment this reply sits under; always null for a DM. */
      parentItemId: string | null;
      /** The message a scheduled DM replies to; always null for a comment. */
      replyToItemId: string | null;
    };

export interface ConversationDetail {
  row: ConversationRow;
  participant: {
    handle: string;
    displayName: string | null;
    avatarUrl: string | null;
    profileUrl: string | null;
  } | null;
  post: {
    id: string | null;
    caption: string | null;
    thumbnailUrl: string | null;
    mediaType: 'image' | 'video' | 'none';
    publishedAt: string | null;
    platformPostUrl: string | null;
    surfaceLabel: string;
    campaign: { id: string; name: string; dayLabel: string | null } | null;
    answered: { answered: number; total: number };
    likes: number | null;
  } | null;
  mention: {
    text: string;
    permalink: string | null;
    likes: number | null;
    replies: number | null;
  } | null;
  /**
   * A Discord guild channel conversation (its latest guild item has
   * metadata.guildId): many people, one channel. serverName = the guild name,
   * else the connected channel's account name, else ''. null for a Discord DM
   * and every other platform.
   */
  channelChat: { channelName: string | null; serverName: string } | null;
  comments: CommentNode[] | null;
  timeline: TimelineEntry[];
  latestSendLaterAt: string | null;
  canSendLater: boolean;
}

export interface MutationResult {
  row: ConversationRow;
  undo: PatchConversationBody | null;
}

export interface BulkBody {
  ids: string[];
  /** 'done' is @deprecated and means 'open' (Done removed, 0111). */
  action: 'open' | 'later' | 'assign' | 'unread' | 'done';
  laterUntil?: string;
  laterPreset?: LaterPreset;
  laterUntilReply?: boolean;
  assigneeUserId?: string | null;
}

export interface BulkResult {
  rows: ConversationRow[];
  undo: { ids: string[]; previous: Record<string, PatchConversationBody> };
}

export interface ProfileStats {
  firstMessageAt: string | null;
  conversations: number;
  commentsOnOurPosts: number;
  recent: { label: string; at: string; conversationId: string | null }[];
}

/**
 * The contract's superset: every field the legacy scheduled-message DTO
 * returns (the Planner keeps reading them) plus the new ones.
 */
export interface ScheduledDto {
  id: string;
  workspaceId: string;
  channelId: number;
  type: 'comment' | 'dm';
  threadKey: string;
  /** The comment this reply sits under; always null for a DM. */
  parentItemId: string | null;
  /** The message a scheduled DM replies to; always null for a comment. */
  replyToItemId: string | null;
  platformPostId: string | null;
  conversationId: string | null; // the platform conversation id, as today
  targetLabel: string | null;
  text: string;
  textPreview?: string;
  scheduledAt: string;
  timezone: string | null;
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled';
  errorMessage: string | null;
  platform?: string;
  // legacy fields still returned by the old DTO
  createdByUserId: string | null;
  sentInboxItemId: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  // new fields
  inboxConversationId: string;
  sendAt: string; // = scheduledAt
  by: UserRef | null;
  attachments: Attachment[];
  error: string | null; // = errorMessage
}

export interface SavedReply {
  id: string;
  name: string;
  shortcut: string;
  body: string;
  usageCount: number;
  createdBy: UserRef | null;
  updatedAt: string;
}

/** Why a WhatsApp template send failed (spec 5.10), sync or async. */
export type SendErrorCode =
  | 'MARKETING_LIMIT'
  | 'US_MARKETING'
  | 'MARKETING_OPTED_OUT'
  | 'TEMPLATE_PAUSED'
  | 'TEMPLATE_DISABLED'
  | 'TEMPLATE_NOT_FOUND'
  | 'TEMPLATE_VALUES_INVALID'
  | 'UNDELIVERABLE'
  | 'MESSAGING_LIMIT'
  | 'PAYMENT_ISSUE'
  | 'ACCOUNT_RESTRICTED'
  | 'RATE_LIMITED'
  | 'PLATFORM_ERROR';

export type SendFailureCode =
  | 'REPLY_WINDOW_CLOSED'
  | 'CHANNEL_DISCONNECTED'
  | 'REPLIED_FIRST'
  | SendErrorCode;

/** The header of a sent template, as the bubble draws it (spec 5.10). */
export type TemplateHeaderMeta =
  | { kind: 'text'; text: string }
  | {
      kind: 'image' | 'video' | 'document';
      url: string;
      filename?: string;
    }
  | { kind: 'location'; name: string; address: string };

/** `timeline[].template` of a message entry: the template as it was sent. */
export interface TimelineTemplate {
  templateId: string | null;
  name: string;
  category: TemplateCategory;
  header: TemplateHeaderMeta | null;
  body: string;
  footer: string | null;
  buttons: { type: string; text: string }[];
}

/** `timeline[].delivery` of a message entry: what WhatsApp said about it. */
export interface DeliveryInfo {
  state: 'sent' | 'delivered' | 'read' | 'failed';
  at: string;
  error: {
    code: SendErrorCode;
    metaCode: number;
    title: string;
    detail: string;
  } | null;
}

// Realtime (socket.io, room `workspace:<id>`)
export interface ConversationUpsertedEvent {
  workspaceId: string;
  row: ConversationRow;
}
export interface ConversationRemovedEvent {
  workspaceId: string;
  id: string;
}
/** Many chats changed at once; event name: 'inbox.conversations.changed'. */
export interface ConversationsChangedEvent {
  workspaceId: string;
}
/** Event name: 'inbox.conversation.counts.changed'. */
export interface ConversationCountsChangedEvent {
  workspaceId: string;
  counts: InboxCounts;
}
export interface TimelineAppendedEvent {
  workspaceId: string;
  conversationId: string;
  entry: TimelineEntry | null; // the client refetches detail when null
  commentId: string | null;
}
export interface TypingEvent {
  workspaceId: string;
  conversationId: string;
  user: UserRef;
  state: 'start' | 'stop';
}
/** client -> server, event name 'inbox:typing'. */
export interface TypingClientEvent {
  workspaceId: string;
  conversationId: string;
  state: 'start' | 'stop';
}
