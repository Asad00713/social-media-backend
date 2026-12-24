import {
  ConflictException,
  ForbiddenException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNull,
  lt,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { liveChannel } from '../channels/lib/live-channel';
import { db, type DbType } from '../drizzle/db';
import {
  inboxItems,
  InboxItem,
  InboxItemStatus,
  InboxItemType,
  NewInboxItem,
} from '../drizzle/schema/inbox.schema';
import {
  PLATFORM_CONFIG,
  socialMediaChannels,
  SupportedPlatform,
} from '../drizzle/schema/channels.schema';
import { workspace } from '../drizzle/schema/workspace.schema';
import { workspaceInvitation } from '../drizzle/schema/workspace-invitation.schema';
import { users } from '../drizzle/schema/users.schema';
import { AnalyticsEventEmitter } from '../realtime/analytics-event-emitter.service';
import { ChannelService } from '../channels/services/channel.service';
import { FacebookService } from '../channels/services/facebook.service';
import { InstagramService } from '../channels/services/instagram.service';
import { InboxDispatcher } from './services/inbox-dispatcher.service';
import {
  IMPORTED_METADATA_KEY,
  isImportedMetadata,
  notImported,
} from './lib/imported';
import {
  CANNOT_REPLY_TO_MESSAGE,
  assertDmRepliesSupported,
  checkDmReplyTarget,
} from './lib/dm-reply-target';
import {
  CARD_WITHOUT_FILES,
  CARD_WITHOUT_TEXT,
  ONE_CARD,
  cardNotSupported,
  dmCardMetadata,
  type ContactCard,
  type DmCard,
  type SharedLocation,
} from './lib/dm-card';
import { dmFileRefusal } from './lib/dm-file-limits';
import { inboxR2KindOf } from './services/meta-dm-media.service';
import { CloudflareR2Service } from '../media/cloudflare-r2.service';
import { InboxRealtimeService } from './conversations/services/inbox-realtime.service';
import { ConversationSyncService } from './conversations/services/conversation-sync.service';
import { ConversationResyncService } from './conversations/services/conversation-resync.service';
import { InboxSettingsService } from './conversations/services/inbox-settings.service';
import { InboxNotifyService } from './conversations/services/inbox-notify.service';
import { SendLockService } from './conversations/services/send-lock.service';
import { TemplateImageService } from '../media/template-image.service';
import {
  ChannelNotConnectedError,
  InboxSendError,
  PlatformMessageGoneError,
  ReplyWindowClosedError,
  isPlatformMessageGone,
  withSendError,
} from './conversations/lib/send-error';
import type { UserRef } from './conversations/dto/contract';
import { loadDmReplyTo } from './conversations/lib/dm-reply-quote';
import {
  messageEntryOf,
  platformAliasesOf,
} from './conversations/lib/timeline-entry';
import {
  DM_EDIT_PLATFORMS,
  DM_REACTION_PLATFORMS,
  hasPlatformId,
  isDeletedDm,
  isTextOnlyDm,
  myReactionOf,
} from './conversations/lib/dm-message-actions';
import {
  InboxReactionsService,
  normalizeReactionEmoji,
} from './services/inbox-reactions.service';
import { isContentRedacted } from './conversations/lib/content-redaction';
import type { SyncIntent } from './conversations/lib/lifecycle';
import { computeLegacyCounts } from './legacy-counts';
import {
  findMetaTemplateByName,
  findTemplateById,
} from '../whatsapp-templates/whatsapp-template-lookup';
import { whatsappMessageTemplates } from '../drizzle/schema/whatsapp-templates.schema';
import { whatsappContacts } from '../drizzle/schema/whatsapp-contacts.schema';
import { findConsent } from './repositories/whatsapp-contact-consents.repository';
import type { WhatsAppMessageTemplate } from '../drizzle/schema/whatsapp-templates.schema';
import { isMetaGraphError } from '../channels/services/meta-graph';
import { formatTemplateDate } from '../whatsapp-templates/lib/template-dates';
import {
  sendErrorMetaOf,
  sendErrorOf,
} from '../whatsapp-templates/lib/send-errors';
import {
  compileSendComponents,
  renderTemplateMessage,
  sendSupport,
} from '../whatsapp-templates/lib/template-send';
import {
  templateError,
  validationFailed,
} from '../whatsapp-templates/whatsapp-template-errors';
import type { TemplateSendValues } from '../whatsapp-templates/types/send-contract';
import { decodeDmThreadKey } from './conversations/lib/thread-key';
import type { ResolvedChannel } from './adapters/inbox-adapter.interface';
import { InboxFolder, InboxSort } from './dto/list-comments.dto';
import { InjectQueue } from '@nestjs/bullmq';
import { pollDedupId } from './schedulers/poll-dedup';
import { Queue } from 'bullmq';
import { QUEUES } from '../queue/queue.module';
import { liveWorkspaces } from '../posts/soft-delete/soft-delete';
import { noteTemplateSent } from '../whatsapp-campaigns/send-ledger';

/**
 * Per-send options. `typingStartedAt` (set, with no `force`) turns on the
 * REPLIED_FIRST collision check. A send never changes the conversation's
 * status (Done was removed in 0111).
 */
export interface SendOptions {
  typingStartedAt?: Date;
  force?: boolean;
  /**
   * DMs only: our inbox_items id of the message this send answers. Resolved
   * inside the send lock to the platform's own id.
   */
  replyToItemId?: string;
  /**
   * When the reply target was deleted (or its row is gone), send without the
   * reply instead of refusing. A scheduled send uses it: the teammate chose
   * the parent long before it fires, and the message should still go out.
   */
  replyIfPresent?: boolean;
  /**
   * DMs only: send this contact card / location instead of text and files
   * (WhatsApp and Telegram). Never both; never with attachments.
   */
  contact?: ContactCard;
  location?: SharedLocation;
}

export interface CommentThreadSummary {
  /** Synthetic key: `<channelId>:<platformPostId>` */
  id: string;
  type: 'comment';
  channelId: string;
  platform: SupportedPlatform;
  post: {
    id: string;
    caption: string | null;
    thumbnailUrl?: string;
    mediaType: 'image' | 'video' | 'none';
    publishedAt: string;
    platformPostUrl?: string;
  };
  latestCommenter: {
    handle: string;
    displayName: string;
    avatarUrl?: string;
  };
  status: InboxItemStatus;
  lastCommentText: string;
  /**
   * True when `lastCommentText` (and the wiped author fields) were nulled by
   * the YouTube retention job (30d post-comment, per YouTube Developer Policy
   * III.E.4.c) rather than genuinely empty. Lets the frontend render an
   * honest "content removed for policy" state instead of a blank preview
   * that looks like a bug.
   */
  contentRedacted: boolean;
  lastCommentAt: string;
  unreadCount: number;
  totalCommentCount: number;
}

export interface CommentNodeDto {
  id: string;
  parentId: string | null;
  author: {
    handle: string;
    displayName: string;
    avatarUrl?: string;
  };
  text: string;
  /** See `CommentThreadSummary.contentRedacted` — same semantics, per-comment. */
  contentRedacted: boolean;
  timestamp: string;
  fromMe: boolean;
  /** Platform identifier of this comment (FB/IG/YT comment id), useful for replying. */
  platformItemId: string;
  status: InboxItemStatus;
  /** Read-only like/favourite count surfaced by the platform. */
  likeCount: number;
  /** Whether this reply is hidden on the platform (threads_manage_replies). */
  isHidden: boolean;
  /**
   * Which teammate composed this, on rows we sent. `author` above is the
   * platform identity — the page or profile — which is identical for everyone
   * on the team, so this is the only thing that tells one colleague's reply
   * from another's. Absent on inbound rows and on replies sent before the
   * `authored_by_user_id` column existed.
   */
  repliedBy?: { id: string; name: string };
  replies: CommentNodeDto[];
}

export interface CommentThreadDetail extends CommentThreadSummary {
  rootComments: CommentNodeDto[];
}

// ============================================================================
// Mentions — flat list (not grouped by post; see `listMentions`)
// ============================================================================

export interface MentionItemDto {
  id: string;
  author: {
    handle: string;
    displayName: string;
    avatarUrl?: string;
  };
  text: string;
  /** See `CommentThreadSummary.contentRedacted` — same semantics, per-mention. */
  contentRedacted: boolean;
  timestamp: string;
  /** Link back to the mention on the platform, when the adapter captured one. */
  permalink?: string;
  platformItemId: string;
  isHidden: boolean;
}

// ============================================================================
// DM types — Phase 2.1
// ============================================================================

export interface DmConversationSummaryDto {
  /** Synthetic key: `<channelId>:<conversationId>` — used in URLs. */
  id: string;
  type: 'dm';
  channelId: string;
  platform: SupportedPlatform;
  conversationId: string;
  participant: {
    platformId: string;
    handle: string;
    displayName: string;
    avatarUrl?: string;
  };
  lastMessageText: string;
  /**
   * Phase 2.3 — structured hint for the list-row preview. Frontend renders a
   * Lucide icon matching the kind alongside the text label. 'text' = no
   * special rendering (just the text), other values = icon + label.
   */
  lastMessageKind: 'text' | 'image' | 'voice' | 'video' | 'file';
  lastMessageAt: string;
  lastMessageFromMe: boolean;
  status: InboxItemStatus;
  unreadCount: number;
  totalMessageCount: number;
  /** Cached reply window state (FB/IG only). For Bluesky/Mastodon always { canReply: true }. */
  replyWindow?: {
    canReply: boolean;
    reason?: string;
    windowExpiresAt?: string;
  };
}

export interface DmMessageDto {
  id: string;
  author: {
    handle: string;
    displayName: string;
    avatarUrl?: string;
  };
  text: string;
  timestamp: string;
  fromMe: boolean;
  platformItemId: string;
  status: InboxItemStatus;
  /** Phase 2.3 — media attached to this message. Empty when text-only. */
  attachments?: Array<{
    kind: 'image' | 'voice' | 'video' | 'file' | 'audio';
    url: string;
    contentType?: string;
    thumbnailUrl?: string;
  }>;
  /** See `CommentNodeDto.repliedBy` — same semantics, per DM message. */
  repliedBy?: { id: string; name: string };
}

export interface DmThreadDetail extends DmConversationSummaryDto {
  messages: DmMessageDto[];
}

export interface InboxCounts {
  perChannel: { channelId: number; comments: number; dms: number }[];
  smartFolders: {
    all: number;
    unread: number;
    needs_reply: number;
    done: number;
  };
  total: number;
}

export interface UpsertCommentInput {
  workspaceId: string;
  channelId: number;
  platform: SupportedPlatform;
  /** Optional — mentions (ingested via `upsertMention`) carry no post linkage. */
  platformPostId?: string;
  platformItemId: string;
  platformParentId?: string | null;
  ourPostId?: string | null;
  authorPlatformId?: string | null;
  authorHandle?: string | null;
  authorDisplayName?: string | null;
  authorAvatarUrl?: string | null;
  text: string;
  fromMe?: boolean;
  /** Explicit @mention flag. When omitted, defaults to true only for the
   *  mention-poll path (itemType==='mention'). The Threads reply webhook sets
   *  this true when the reply text @mentions our handle, so a reply-mention
   *  reaches the Mentions tab instantly instead of waiting for the poll. */
  isMention?: boolean;
  /** Platform-reported like count — stored under metadata.likeCount. */
  likeCount?: number;
  platformCreatedAt: Date;
  /** Cached post info (caption/thumbnail/etc) — stored under metadata.post. */
  postSnapshot?: Partial<CommentThreadSummary['post']>;
  metadata?: Record<string, any>;
  /**
   * The teammate who composed this row. Only meaningful with `fromMe: true` —
   * ingested rows were written by someone outside the workspace.
   */
  authoredByUserId?: string | null;
}

/**
 * Input for `upsertMention` — the same shape as `UpsertCommentInput` minus the
 * post-linkage fields, which are always null for @mentions (they ingest as
 * account-level items, not grouped under a post thread).
 */
export type UpsertMentionInput = Omit<
  UpsertCommentInput,
  'platformPostId' | 'ourPostId' | 'postSnapshot' | 'likeCount'
>;

/**
 * Whether a row's `text` was wiped by the YouTube retention job rather than
 * genuinely empty. Re-exported from its single implementation in
 * `conversations/lib/content-redaction.ts` (the conversation libs must not
 * import this service graph).
 */
export { isContentRedacted };

/**
 * The `id` of a send DTO whose message the platform accepted but whose row we
 * could not write (I1). The controller then answers `row: null`, and the
 * scheduled processor marks its row sent without an item id.
 */
export const UNRECORDED_SEND_ID = '';

/** What a platform hands back for a delivered comment or DM. */
interface DeliveredSend {
  platformItemId: string;
  platformParentId?: string | null;
  text: string;
  platformCreatedAt: Date;
}

/** Our own identity on a channel, as it is written onto the rows we send. */
interface DeliveredIdentity {
  handle: string;
  displayName: string;
  avatarUrl?: string;
}

type ChannelIdentitySource = Pick<
  ResolvedChannel,
  'username' | 'accountName' | 'profilePictureUrl' | 'platformAccountId'
>;

/** The same identity `loadMyIdentity` reads, from a channel already in hand. */
function identityOfChannel(ch: ChannelIdentitySource): DeliveredIdentity {
  return {
    handle: ch.username?.replace(/^@+/, '').trim() || ch.accountName,
    displayName: ch.accountName,
    avatarUrl: ch.profilePictureUrl ?? undefined,
  };
}

function dmIdentityOfChannel(
  ch: ChannelIdentitySource,
): DeliveredIdentity & { platformId: string } {
  return { ...identityOfChannel(ch), platformId: ch.platformAccountId };
}

function authorOf(identity: DeliveredIdentity): CommentNodeDto['author'] {
  return {
    handle: identity.handle,
    displayName: identity.displayName,
    avatarUrl: identity.avatarUrl,
  };
}

/** The legacy node for a delivered comment that has no row (I1). */
function unrecordedNode(
  created: DeliveredSend,
  identity: DeliveredIdentity,
  repliedBy: { id: string; name: string } | undefined,
): CommentNodeDto {
  return {
    repliedBy,
    id: UNRECORDED_SEND_ID,
    parentId: created.platformParentId ?? null,
    author: authorOf(identity),
    text: created.text,
    contentRedacted: false,
    timestamp: created.platformCreatedAt.toISOString(),
    fromMe: true,
    platformItemId: created.platformItemId,
    status: 'replied',
    likeCount: 0,
    isHidden: false,
    replies: [],
  };
}

/** Shortest query we will run. See `buildSearchCondition`. */
export const MIN_SEARCH_LENGTH = 2;

/**
 * `ILIKE` pattern for a user-typed query.
 *
 * The escaping is the point. `%`, `_` and `\` are all wildcards or escapes in
 * a LIKE pattern, so a user searching for `50%` would otherwise match every
 * row in the table, and `a_b` would match `axb`. Backslash goes first —
 * escaping it after the others would double-escape what they just added.
 *
 * Exported as a pure function so it is unit-testable without the db singleton,
 * following the `isContentRedacted` precedent above.
 */
export function buildSearchPattern(q: string): string {
  const escaped = q
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_');
  return `%${escaped}%`;
}

/** Whether a query is worth running at all. */
export function isSearchable(q?: string): boolean {
  return !!q && q.trim().length >= MIN_SEARCH_LENGTH;
}

/**
 * Exact lookup of our post for a (channelId, platformPostId) pair, newest
 * first, LIMIT 1. Targets store channelId as a string in current rows and as a
 * number in older ones, so both forms are matched; each @> is index-assisted
 * by posts_targets_gin_idx.
 *
 * The containment filter sits in a MATERIALIZED CTE so it is a fence: without
 * it, for a post that is not ours (no match) the planner can pick a backwards
 * walk of posts_created_at_idx for ORDER BY .. LIMIT 1 and scan the whole
 * table. The GIN index always drives; the sort happens on the few matches.
 */
export function findOurPostIdQuery(channelId: number, platformPostId: string) {
  const asString = JSON.stringify([
    { channelId: String(channelId), platformPostId },
  ]);
  const asNumber = JSON.stringify([{ channelId, platformPostId }]);
  return sql`
    WITH matches AS MATERIALIZED (
      SELECT "id", "created_at" FROM "posts"
      WHERE ("targets" @> ${asString}::jsonb OR "targets" @> ${asNumber}::jsonb)
    )
    SELECT "id" FROM matches ORDER BY "created_at" DESC LIMIT 1`;
}

/** Runs {@link findOurPostIdQuery}; returns the post id or null. */
export async function findOurPostIdRows(
  database: DbType,
  channelId: number,
  platformPostId: string,
): Promise<{ id: string }[]> {
  const res = await database.execute<{ id: string }>(
    findOurPostIdQuery(channelId, platformPostId),
  );
  return res.rows;
}

const errMsg = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

const CANNOT_REACT = "You can't react to that message.";
const UNUSABLE_EMOJI = "That emoji can't be used as a reaction.";
const CANNOT_EDIT = "That message can't be edited.";
const TEXT_ONLY_EDIT = 'Only a text message can be edited.';

/** The platform's name as the product shows it ('WhatsApp', 'Telegram'). */
const platformLabelOf = (platform: string): string =>
  PLATFORM_CONFIG[platform as SupportedPlatform]?.name ?? platform;

/** `metadata.deletedPartIds`: the parts of a send a partly failed delete removed. */
function deletedPartIdsOf(metadata: InboxItem['metadata']): string[] {
  const raw = (metadata as Record<string, unknown> | null)?.deletedPartIds;
  if (!Array.isArray(raw)) return [];
  return raw.filter((id): id is string => typeof id === 'string' && id !== '');
}

/** A WhatsApp conversation `<pnid>:<contactKey>`'s contact key (digits or a BSUID). */
const lastSegmentOf = (conversationId: string): string =>
  conversationId.slice(conversationId.lastIndexOf(':') + 1);

interface IngestFingerprint {
  threadKey: string | null;
  fromMe: boolean;
  authorDisplayName: string | null;
  authorHandle: string | null;
  authorAvatarUrl: string | null;
  authorPlatformId: string | null;
  /** syncThread reads it (last_platform_outbound_at), and a merge can fill it. */
  authoredByUserId: string | null;
  platformParentId: string | null;
  ourPostId: string | null;
  status: string;
  isHidden: boolean;
  text: string | null;
  postCaption: string | null;
  postThumbnail: string | null;
}

/** The same fields, read off a returned (merged) row. */
function fingerprintOf(row: InboxItem): IngestFingerprint {
  const post = (
    row.metadata as {
      post?: { caption?: unknown; thumbnailUrl?: unknown };
    } | null
  )?.post;
  return {
    threadKey: row.threadKey,
    fromMe: row.fromMe,
    authorDisplayName: row.authorDisplayName,
    authorHandle: row.authorHandle,
    authorAvatarUrl: row.authorAvatarUrl,
    authorPlatformId: row.authorPlatformId,
    authoredByUserId: row.authoredByUserId,
    platformParentId: row.platformParentId,
    ourPostId: row.ourPostId,
    status: row.status,
    isHidden: row.isHidden,
    text: row.text,
    postCaption: typeof post?.caption === 'string' ? post.caption : null,
    postThumbnail:
      typeof post?.thumbnailUrl === 'string' ? post.thumbnailUrl : null,
  };
}

function ingestFingerprintDiffers(
  a: IngestFingerprint,
  b: IngestFingerprint,
): boolean {
  return (Object.keys(a) as Array<keyof IngestFingerprint>).some(
    (k) => (a[k] ?? null) !== (b[k] ?? null),
  );
}

/** `(xmax = 0)` is true only for a freshly inserted row of an upsert. */
const returningWithInserted = {
  ...getTableColumns(inboxItems),
  inserted: sql<boolean>`(xmax = 0)`,
};

/** What a history row's media placeholder stands for (null = unknown kind). */
export type MediaPlaceholderKind = 'image' | 'video' | 'audio' | 'file' | null;

/** The `attachments` element `upsertDm` stores (not the adapter's input). */
export interface ImportedAttachment {
  kind: 'image' | 'voice' | 'video' | 'file' | 'audio';
  url: string;
  contentType?: string;
  name?: string | null;
  size?: number | null;
}

/** One message of imported history (WhatsApp Business app coexistence). */
export interface ImportedDmRow {
  conversationId: string;
  platformItemId: string;
  /** The message this one answers (WhatsApp `context.id`). */
  platformParentId?: string | null;
  fromMe: boolean;
  authorPlatformId: string | null;
  authorHandle: string | null;
  authorDisplayName: string | null;
  text: string;
  platformCreatedAt: Date;
  metadata?: Record<string, unknown>;
  attachments?: ImportedAttachment[];
}

/** 500 rows x ~20 columns stays far below Postgres' 65,535 bind-parameter cap. */
const IMPORT_BATCH_SIZE = 500;

@Injectable()
export class InboxService {
  private readonly logger = new Logger(InboxService.name);

  constructor(
    private readonly emitter: AnalyticsEventEmitter,
    private readonly dispatcher: InboxDispatcher,
    private readonly channelService: ChannelService,
    private readonly facebookService: FacebookService,
    private readonly instagramService: InstagramService,
    @InjectQueue(QUEUES.INBOX_POLLING) private readonly pollQueue: Queue,
    private readonly realtime: InboxRealtimeService,
    private readonly conversationSync: ConversationSyncService,
    private readonly resync: ConversationResyncService,
    private readonly inboxSettings: InboxSettingsService,
    private readonly notify: InboxNotifyService,
    private readonly sendLock: SendLockService,
    // Optional so hand-built specs keep their 12 arguments; Nest injects it.
    @Optional() private readonly templateImages?: TemplateImageService,
    // Tells our own inbox uploads (held to our upload cap) from Library /
    // Drive / Canva files (held to the platform's limit only). Optional for
    // the same reason; without it no file is held to our cap.
    @Optional() private readonly r2?: CloudflareR2Service,
    // Stores reactions (ours and inbound) and tells open chats. Optional for
    // the same reason; a reaction or edit without it fails loudly.
    @Optional() private readonly reactions?: InboxReactionsService,
  ) {}

  /**
   * R1: a user action that changed what a conversation row aggregates ends
   * here. The platform action and the item write have already committed, so a
   * failed sync must not turn them into an error response: it is queued for a
   * retry (authored intent included) instead. Never throws. Call it AFTER any
   * transaction has committed (D1: syncThread opens its own).
   */
  private async syncAfterAction(
    workspaceId: string,
    threadKey: string | null | undefined,
    intent: SyncIntent,
  ): Promise<void> {
    // A legacy row with no thread key has no conversation to keep right.
    if (!threadKey) {
      this.logger.debug(
        `skipping conversation sync for a ${intent.kind} action: the item has no thread key`,
      );
      return;
    }
    try {
      await this.conversationSync.syncThread(workspaceId, threadKey, intent);
    } catch (err) {
      this.logger.error(
        `conversation sync failed for ${threadKey} after a user action, queued for retry: ${errMsg(err)}`,
      );
      await this.resync.enqueue(workspaceId, threadKey, intent);
    }
  }

  /**
   * Stamp the sending teammate on our own row. The platform echo may have
   * landed first without an author, and an upsert never overwrites one.
   * Never throws (the send already happened).
   */
  private async stampAuthor(rowId: string, userId: string): Promise<void> {
    try {
      await db
        .update(inboxItems)
        .set({ authoredByUserId: userId })
        .where(
          and(eq(inboxItems.id, rowId), isNull(inboxItems.authoredByUserId)),
        );
    } catch (err) {
      this.logger.error(
        `author stamp failed for item ${rowId}: ${errMsg(err)}`,
      );
    }
  }

  /** Runs a send step and maps whatever it throws onto the contract's failure shape. */
  private sendStep<T>(fn: () => Promise<T>): Promise<T> {
    return withSendError(fn);
  }

  /**
   * I1: a step that runs AFTER the platform accepted a send. It must never
   * fail the call: a 5xx makes the client retry and a throw makes the
   * scheduled processor retry, and both post the message twice. Logs and
   * yields null instead.
   */
  private async afterDelivery<T>(
    what: string,
    step: () => Promise<T>,
  ): Promise<T | null> {
    try {
      return await step();
    } catch (err) {
      this.logger.error(
        `${what} failed after a delivered send: ${errMsg(err)}`,
      );
      return null;
    }
  }

  /** Our row for a delivered send, when the upsert returned none (an echo won). */
  private async findOwnRow(
    channelId: number,
    platformItemId: string,
  ): Promise<InboxItem | null> {
    const row = await this.afterDelivery('own row read', () =>
      db.query.inboxItems.findFirst({
        where: and(
          eq(inboxItems.channelId, channelId),
          eq(inboxItems.platformItemId, platformItemId),
        ),
      }),
    );
    return row ?? null;
  }

  private async selfAuthorAfterDelivery(
    userId: string,
  ): Promise<{ id: string; name: string } | undefined> {
    return (
      (await this.afterDelivery('sender name read', () =>
        this.loadSelfAuthor(userId),
      )) ?? undefined
    );
  }

  /**
   * I1: the send is delivered but our copy of it is not written. Queue a
   * resync carrying the outbound intent, so the conversation catches up once
   * the webhook echo or the next poll stores the row. Never throws.
   */
  private async resyncUnrecorded(
    workspaceId: string,
    threadKey: string | null | undefined,
    intent: SyncIntent,
  ): Promise<void> {
    this.logger.error(
      `no row for a send in ${threadKey ?? '(no thread key)'} after a delivered send; answering without it and queueing a resync`,
    );
    if (threadKey) await this.resync.enqueue(workspaceId, threadKey, intent);
  }

  async userRefOf(userId: string | null): Promise<UserRef | null> {
    if (!userId) return null;
    const u = await db.query.users.findFirst({
      where: eq(users.id, userId),
      columns: { id: true, name: true, avatarUrl: true },
    });
    return u ? { id: u.id, name: u.name ?? '', avatarUrl: u.avatarUrl } : null;
  }

  /** 409 REPLIED_FIRST: someone answered after the sender started typing. */
  private async refuseRepliedFirst(found: {
    text: string | null;
    at: Date;
    byUserId: string | null;
  }): Promise<never> {
    throw new ConflictException({
      code: 'REPLIED_FIRST',
      reply: {
        by: await this.userRefOf(found.byUserId),
        text: found.text ?? '',
        at: found.at.toISOString(),
      },
    });
  }

  /**
   * The latest outbound row matching `scope` (the part that differs between a
   * DM conversation and one comment) after `since`, from anyone but the
   * sender; refuses with REPLIED_FIRST when there is one. A NULL author is a
   * reply made on the platform itself.
   */
  private async refuseIfOutboundAfter(
    workspaceId: string,
    channelId: number,
    scope: SQL,
    userId: string,
    since: Date,
  ): Promise<void> {
    const [found] = await db
      .select({
        id: inboxItems.id,
        text: inboxItems.text,
        platformCreatedAt: inboxItems.platformCreatedAt,
        authoredByUserId: inboxItems.authoredByUserId,
      })
      .from(inboxItems)
      .where(
        and(
          eq(inboxItems.workspaceId, workspaceId),
          eq(inboxItems.channelId, channelId),
          eq(inboxItems.fromMe, true),
          scope,
          gt(inboxItems.platformCreatedAt, since),
          or(
            isNull(inboxItems.authoredByUserId),
            ne(inboxItems.authoredByUserId, userId),
          ),
        ),
      )
      .orderBy(desc(inboxItems.platformCreatedAt))
      .limit(1);
    if (found) {
      await this.refuseRepliedFirst({
        text: found.text,
        at: found.platformCreatedAt,
        byUserId: found.authoredByUserId,
      });
    }
  }

  /**
   * DM collision: an outbound row of the conversation after
   * `typingStartedAt`. Run INSIDE the send lock.
   */
  private async assertNoDmCollision(
    workspaceId: string,
    channelId: number,
    conversationId: string,
    userId: string,
    since: Date,
  ): Promise<void> {
    await this.refuseIfOutboundAfter(
      workspaceId,
      channelId,
      eq(inboxItems.conversationId, conversationId),
      userId,
      since,
    );
  }

  /**
   * Comment collision, PER COMMENT: an outbound reply under the target comment,
   * or the target itself marked answered, after `typingStartedAt`. Teammates
   * answering different comments on one post never collide. Run INSIDE the
   * send lock.
   */
  private async assertNoCommentCollision(
    workspaceId: string,
    target: InboxItem,
    userId: string,
    since: Date,
  ): Promise<void> {
    await this.refuseIfOutboundAfter(
      workspaceId,
      target.channelId,
      eq(inboxItems.platformParentId, target.platformItemId),
      userId,
      since,
    );

    // Answered without a row of ours under it (marked replied, or on the platform).
    const fresh = await db.query.inboxItems.findFirst({
      where: eq(inboxItems.id, target.id),
      columns: { repliedAt: true, repliedByUserId: true },
    });
    if (
      fresh?.repliedAt &&
      fresh.repliedAt > since &&
      fresh.repliedByUserId !== userId
    ) {
      await this.refuseRepliedFirst({
        text: null,
        at: fresh.repliedAt,
        byUserId: fresh.repliedByUserId,
      });
    }
  }

  /**
   * The item a send just wrote, for the response builders (the send methods
   * return the frozen legacy DTOs, which do not carry what the new `node` /
   * `entry` need).
   */
  async loadItemForResponse(
    workspaceId: string,
    itemId: string,
  ): Promise<InboxItem> {
    // A delivered send with no row (I1): the builder falls back to row: null.
    if (itemId === UNRECORDED_SEND_ID) {
      throw new NotFoundException('The send was delivered but not recorded');
    }
    const item = await db.query.inboxItems.findFirst({
      where: and(
        eq(inboxItems.id, itemId),
        eq(inboxItems.workspaceId, workspaceId),
      ),
    });
    if (!item) throw new NotFoundException('Item not found');
    return item;
  }

  /** Resolve our own identity on a channel for `fromMe` row authorship. */
  private async loadMyIdentity(channelId: number): Promise<{
    handle: string;
    displayName: string;
    avatarUrl?: string;
  }> {
    const ch = await db.query.socialMediaChannels.findFirst({
      where: eq(socialMediaChannels.id, channelId),
      columns: {
        username: true,
        accountName: true,
        profilePictureUrl: true,
      },
    });
    if (!ch) return { handle: 'me', displayName: 'You' };
    return {
      handle: ch.username?.replace(/^@+/, '').trim() || ch.accountName,
      displayName: ch.accountName,
      avatarUrl: ch.profilePictureUrl ?? undefined,
    };
  }

  /** Load + decrypt token + shape into ResolvedChannel for an adapter call. */
  private async resolveChannel(
    channelId: number,
    workspaceId: string,
    requireConnected = false,
  ): Promise<ResolvedChannel> {
    const channel = await db.query.socialMediaChannels.findFirst({
      where: and(
        eq(socialMediaChannels.id, channelId),
        eq(socialMediaChannels.workspaceId, workspaceId),
      ),
    });
    if (!channel) throw new NotFoundException('Channel not found');
    // A send never reaches the platform on a channel that needs reconnecting.
    if (requireConnected && channel.connectionStatus !== 'connected') {
      throw new ChannelNotConnectedError();
    }

    // getAccessToken handles decryption + auto-refresh.
    const accessToken = await this.channelService.getAccessToken(
      channelId,
      workspaceId,
    );

    return {
      id: channel.id,
      workspaceId: channel.workspaceId,
      platform: channel.platform as SupportedPlatform,
      platformAccountId: channel.platformAccountId,
      accessToken,
      metadata: channel.metadata ?? {},
      username: channel.username,
      accountName: channel.accountName,
      profilePictureUrl: channel.profilePictureUrl,
    };
  }

  // ==========================================================================
  // Workspace access
  // ==========================================================================

  private async assertWorkspaceAccess(
    workspaceId: string,
    userId: string,
  ): Promise<void> {
    const owned = await db.query.workspace.findFirst({
      where: and(
        eq(workspace.id, workspaceId),
        eq(workspace.ownerId, userId),
        liveWorkspaces(),
      ),
      columns: { id: true },
    });
    if (owned) return;

    const member = await db.query.workspaceInvitation.findFirst({
      where: and(
        eq(workspaceInvitation.workspaceId, workspaceId),
        eq(workspaceInvitation.userId, userId),
        eq(workspaceInvitation.status, 'ACCEPTED'),
      ),
      columns: { id: true },
    });
    if (!member) {
      throw new ForbiddenException('No access to this workspace');
    }
  }

  /** Public wrapper for controllers that need the same access rule. */
  async assertWorkspaceAccessPublic(
    workspaceId: string,
    userId: string,
  ): Promise<void> {
    return this.assertWorkspaceAccess(workspaceId, userId);
  }

  // ==========================================================================
  // List threads (grouped by post)
  // ==========================================================================

  async listCommentThreads(
    workspaceId: string,
    userId: string,
    options: {
      channelId?: string;
      folder?: InboxFolder;
      status?: InboxItemStatus;
      cursor?: string;
      limit?: number;
      q?: string;
      sort?: InboxSort;
    },
  ): Promise<{ threads: CommentThreadSummary[]; nextCursor: string | null }> {
    await this.assertWorkspaceAccess(workspaceId, userId);

    const limit = Math.min(options.limit ?? 20, 100);
    const conditions = [
      eq(inboxItems.workspaceId, workspaceId),
      eq(inboxItems.type, 'comment'),
      // Hide archived rows so a "deleted" thread drops out of the list. A new
      // incoming comment inserts an un-archived row → the thread reappears.
      isNull(inboxItems.archivedAt),
    ];

    if (isSearchable(options.q)) {
      conditions.push(this.searchCondition(options.q as string));
    }

    if (options.channelId && options.channelId !== 'all') {
      const channelIdNum = Number(options.channelId);
      if (Number.isFinite(channelIdNum)) {
        conditions.push(eq(inboxItems.channelId, channelIdNum));
      }
    }

    // Folder → status mapping. 'all' = no extra filter.
    const statusFilter = options.status ?? this.folderToStatus(options.folder);
    if (statusFilter) {
      conditions.push(eq(inboxItems.status, statusFilter));
    }

    if (options.cursor) {
      const cursorDate = new Date(options.cursor);
      if (!Number.isNaN(cursorDate.getTime())) {
        conditions.push(lt(inboxItems.platformCreatedAt, cursorDate));
      }
    }

    // Pull a generous batch of recent items; group in memory.
    // Worth optimizing later with a per-post window function if list grows.
    const rows = await db
      .select()
      .from(inboxItems)
      .where(and(...conditions))
      .orderBy(desc(inboxItems.platformCreatedAt))
      .limit(limit * 10);

    const groups = new Map<string, InboxItem[]>();
    for (const row of rows) {
      if (!row.platformPostId) continue;
      const key = `${row.channelId}:${row.platformPostId}`;
      const list = groups.get(key) ?? [];
      list.push(row);
      groups.set(key, list);
    }

    // Map each group → summary. Use the freshest comment as the "latest".
    // We previously filtered fromMe items out here, but that was too aggressive
    // — it hid threads whose own-chained-replies had wrongly been flagged
    // fromMe, plus legit external comments on platforms whose author-id wasn't
    // captured cleanly. Show every thread; the per-row preview reflects the
    // newest activity regardless of authorship.
    const summariesRaw: { summary: CommentThreadSummary; latestAt: Date }[] =
      [];
    for (const [key, items] of groups) {
      items.sort(
        (a, b) => b.platformCreatedAt.getTime() - a.platformCreatedAt.getTime(),
      );
      const latest = items[0];
      const unread = items.filter(
        (i) => i.status === 'unread' && !i.fromMe,
      ).length;
      // Iterate to find post info — our own reply rows don't carry it.
      const postMeta = this.resolvePostMeta(items);

      summariesRaw.push({
        summary: {
          id: key,
          type: 'comment',
          channelId: String(latest.channelId),
          platform: latest.platform,
          post: {
            id: latest.platformPostId!,
            caption: postMeta.caption ?? null,
            thumbnailUrl: postMeta.thumbnailUrl,
            mediaType: postMeta.mediaType ?? 'none',
            publishedAt:
              postMeta.publishedAt ?? latest.platformCreatedAt.toISOString(),
            platformPostUrl: postMeta.platformPostUrl,
          },
          latestCommenter: {
            handle: latest.authorHandle?.trim() || 'unknown',
            // `||` so empty-string (Bluesky frequently returns "" for
            // accounts that haven't set a display name) falls back to handle.
            displayName:
              latest.authorDisplayName?.trim() ||
              latest.authorHandle?.trim() ||
              'Unknown',
            avatarUrl: latest.authorAvatarUrl ?? undefined,
          },
          status: this.deriveThreadStatus(items),
          lastCommentText: latest.text ?? '',
          contentRedacted: isContentRedacted(latest),
          lastCommentAt: latest.platformCreatedAt.toISOString(),
          unreadCount: unread,
          totalCommentCount: items.length,
        },
        latestAt: latest.platformCreatedAt,
      });
    }

    this.sortThreadSummaries(summariesRaw, options.sort);

    const sliced = summariesRaw.slice(0, limit);
    const nextCursor =
      summariesRaw.length > limit
        ? summariesRaw[limit - 1].latestAt.toISOString()
        : null;

    return {
      threads: sliced.map((s) => s.summary),
      nextCursor,
    };
  }

  // ==========================================================================
  // List mentions (flat — every item flagged is_mention, whether it's a pure
  // account-level mention or a comment on our post that also @mentions us.
  // Same filter/cursor shape as `listCommentThreads`, minus the grouping step.)
  // ==========================================================================

  async listMentions(
    workspaceId: string,
    userId: string,
    options: {
      channelId?: string;
      folder?: InboxFolder;
      status?: InboxItemStatus;
      cursor?: string;
      limit?: number;
      q?: string;
      sort?: InboxSort;
    },
  ): Promise<{ mentions: MentionItemDto[]; nextCursor: string | null }> {
    await this.assertWorkspaceAccess(workspaceId, userId);

    const limit = Math.min(options.limit ?? 20, 100);
    const conditions = [
      eq(inboxItems.workspaceId, workspaceId),
      // Flag-based, not type-based: a reply on our post that @mentions us is a
      // comment (type='comment') AND a mention (is_mention=true), so it surfaces
      // in BOTH tabs. Pure mentions (type='mention') are also is_mention=true.
      eq(inboxItems.isMention, true),
      isNull(inboxItems.archivedAt),
    ];

    if (isSearchable(options.q)) {
      conditions.push(this.searchCondition(options.q as string));
    }

    if (options.channelId && options.channelId !== 'all') {
      const channelIdNum = Number(options.channelId);
      if (Number.isFinite(channelIdNum)) {
        conditions.push(eq(inboxItems.channelId, channelIdNum));
      }
    }

    // Folder → status mapping. 'all' = no extra filter.
    const statusFilter = options.status ?? this.folderToStatus(options.folder);
    if (statusFilter) {
      conditions.push(eq(inboxItems.status, statusFilter));
    }

    if (options.cursor) {
      const cursorDate = new Date(options.cursor);
      if (!Number.isNaN(cursorDate.getTime())) {
        conditions.push(
          options.sort === 'oldest'
            ? gt(inboxItems.platformCreatedAt, cursorDate)
            : lt(inboxItems.platformCreatedAt, cursorDate),
        );
      }
    }

    // Flat list — fetch one extra row past `limit` to know if there's a next
    // page, instead of the `limit * 10` over-fetch `listCommentThreads` needs
    // for its in-memory grouping.
    // `oldest` flips the keyset direction, which is why the cursor comparison
    // above is chosen from the same flag — a `lt` cursor walked ascending
    // would page backwards past rows it already returned.
    const rows = await db
      .select()
      .from(inboxItems)
      .where(and(...conditions))
      .orderBy(
        options.sort === 'oldest'
          ? asc(inboxItems.platformCreatedAt)
          : desc(inboxItems.platformCreatedAt),
      )
      .limit(limit + 1);

    const sliced = rows.slice(0, limit);
    const nextCursor =
      rows.length > limit
        ? sliced[sliced.length - 1].platformCreatedAt.toISOString()
        : null;

    return {
      mentions: sliced.map((row) => ({
        id: row.id,
        author: {
          handle: row.authorHandle?.trim() || 'unknown',
          displayName:
            row.authorDisplayName?.trim() ||
            row.authorHandle?.trim() ||
            'Unknown',
          avatarUrl: row.authorAvatarUrl ?? undefined,
        },
        text: row.text ?? '',
        contentRedacted: isContentRedacted(row),
        timestamp: row.platformCreatedAt.toISOString(),
        permalink: (row.metadata as { permalink?: string } | null)?.permalink,
        platformItemId: row.platformItemId,
        isHidden: row.isHidden,
      })),
      nextCursor,
    };
  }

  /**
   * Case-insensitive match across everything the user can see on a row: the
   * message text, the author's handle and display name, and the cached post
   * caption. Searching only `text` would miss "show me everything from
   * @farhan", which is the more common query.
   *
   * `ILIKE` rather than full-text search, deliberately: users type partial
   * handles (`@farh`), and FTS matches whole lexemes, so a prefix would score
   * nothing. The trade-off is that this cannot use a b-tree index — acceptable
   * at current volume, and the fix when it isn't is a `pg_trgm` GIN index on
   * exactly this expression, not a different operator.
   */
  /**
   * Order the grouped summaries in place.
   *
   * `unanswered` lifts threads still awaiting us — unread first, then
   * needs_reply — and orders within each band by recency, so it reorders the
   * list without removing anything from it.
   *
   * Sorting happens after grouping because the unit being ordered is the
   * thread, not the row: a thread's position depends on its newest comment and
   * its derived status, neither of which exists until the group is built.
   */
  private sortThreadSummaries(
    rows: {
      summary: { status: InboxItemStatus; unreadCount: number };
      latestAt: Date;
    }[],
    sort?: InboxSort,
  ): void {
    if (sort === 'oldest') {
      rows.sort((a, b) => a.latestAt.getTime() - b.latestAt.getTime());
      return;
    }

    if (sort === 'unanswered') {
      const rank = (r: (typeof rows)[number]) => {
        if (r.summary.unreadCount > 0) return 0;
        if (r.summary.status === 'needs_reply') return 1;
        return 2;
      };
      rows.sort(
        (a, b) =>
          rank(a) - rank(b) || b.latestAt.getTime() - a.latestAt.getTime(),
      );
      return;
    }

    rows.sort((a, b) => b.latestAt.getTime() - a.latestAt.getTime());
  }

  private searchCondition(q: string) {
    const pattern = buildSearchPattern(q.trim());
    const like = (col: unknown) =>
      sql`coalesce(${col}, '') ILIKE ${pattern} ESCAPE '\\'`;
    return sql`(${like(inboxItems.text)} OR ${like(inboxItems.authorHandle)} OR ${like(inboxItems.authorDisplayName)} OR ${like(sql`${inboxItems.metadata}->'post'->>'caption'`)})`;
  }

  /**
   * Resolve the `authored_by_user_id`s present on a set of rows to display
   * names, in ONE query.
   *
   * Batched deliberately: the alternative is a per-row lookup inside the tree
   * builder, which on a 50-comment thread is 50 queries for what is usually
   * one or two distinct teammates. Returns an empty map when no row carries an
   * author, so an all-inbound thread costs no query at all.
   *
   * `users.name` is nullable, so the email's local part is the fallback and
   * 'Teammate' the last resort — a reply whose author has since been deleted
   * still has to render, and a bare uuid on screen would be worse than a
   * generic word.
   */
  /**
   * Pick the teammate for one row out of a pre-loaded map.
   *
   * Returns undefined rather than a placeholder when the map was not supplied
   * — the write paths return a single freshly-created row and have the sending
   * user in hand, so they set `repliedBy` themselves instead of paying for a
   * lookup they do not need.
   */
  private resolveAuthor(
    item: Pick<InboxItem, 'authoredByUserId'>,
    authors?: Map<string, { id: string; name: string }>,
  ): { id: string; name: string } | undefined {
    if (!authors || !item.authoredByUserId) return undefined;
    return authors.get(item.authoredByUserId);
  }

  /**
   * The display name of the user who just sent something, for the row the
   * write endpoints hand straight back.
   *
   * Without it the reply arrives with no teammate badge and only grows one on
   * the next refetch, so what the user just sent would visibly change under
   * them a moment later.
   */
  private async loadSelfAuthor(
    userId: string,
  ): Promise<{ id: string; name: string } | undefined> {
    const map = await this.loadAuthorNames([{ authoredByUserId: userId }]);
    return map.get(userId);
  }

  private async loadAuthorNames(
    items: Pick<InboxItem, 'authoredByUserId'>[],
  ): Promise<Map<string, { id: string; name: string }>> {
    const ids = [
      ...new Set(
        items.map((i) => i.authoredByUserId).filter((id): id is string => !!id),
      ),
    ];
    if (ids.length === 0) return new Map();

    const rows = await db
      .select({ id: users.id, name: users.name, email: users.email })
      .from(users)
      .where(inArray(users.id, ids));

    return new Map(
      rows.map((r) => {
        const local = r.email?.includes('@')
          ? r.email.slice(0, r.email.indexOf('@'))
          : r.email;
        return [
          r.id,
          { id: r.id, name: r.name?.trim() || local?.trim() || 'Teammate' },
        ];
      }),
    );
  }

  private folderToStatus(folder?: InboxFolder): InboxItemStatus | undefined {
    if (!folder || folder === 'all') return undefined;
    if (folder === 'unread') return 'unread';
    if (folder === 'needs_reply') return 'needs_reply';
    // `replied` used to fall through to the `undefined` below, which does not
    // mean "match nothing" but "apply no filter" — so the Replied folder
    // quietly returned the whole inbox while every other folder narrowed it.
    if (folder === 'replied') return 'replied';
    if (folder === 'done') return 'done';
    return undefined;
  }

  /**
   * Thread-level status — used to pick a single colour for the list row.
   * Priority: any unread → 'unread', any needs_reply → 'needs_reply',
   * all replied → 'replied', all done → 'done'.
   */
  private deriveThreadStatus(items: InboxItem[]): InboxItemStatus {
    if (items.some((i) => i.status === 'unread' && !i.fromMe)) return 'unread';
    if (items.some((i) => i.status === 'needs_reply')) return 'needs_reply';
    if (items.every((i) => i.status === 'done')) return 'done';
    return 'replied';
  }

  // ==========================================================================
  // Thread detail (with nested tree)
  // ==========================================================================

  async getThread(
    workspaceId: string,
    userId: string,
    threadKey: string,
  ): Promise<CommentThreadDetail> {
    await this.assertWorkspaceAccess(workspaceId, userId);

    const [channelIdStr, ...rest] = threadKey.split(':');
    const platformPostId = rest.join(':');
    const channelId = Number(channelIdStr);

    if (!Number.isFinite(channelId) || !platformPostId) {
      throw new BadRequestException('Invalid thread key');
    }

    const items = await db
      .select()
      .from(inboxItems)
      .where(
        and(
          eq(inboxItems.workspaceId, workspaceId),
          eq(inboxItems.channelId, channelId),
          eq(inboxItems.platformPostId, platformPostId),
          eq(inboxItems.type, 'comment'),
        ),
      )
      .orderBy(asc(inboxItems.platformCreatedAt));

    if (items.length === 0) {
      throw new NotFoundException('Thread not found');
    }

    // One query for every teammate referenced in the thread, before the tree
    // is built — see `loadAuthorNames`.
    const authors = await this.loadAuthorNames(items);
    const rootComments = this.buildCommentTree(items, authors);
    const latest = items[items.length - 1];
    const unread = items.filter(
      (i) => i.status === 'unread' && !i.fromMe,
    ).length;
    const postMeta = this.resolvePostMeta(items);

    return {
      id: threadKey,
      type: 'comment',
      channelId: String(latest.channelId),
      platform: latest.platform,
      post: {
        id: platformPostId,
        caption: postMeta.caption ?? null,
        thumbnailUrl: postMeta.thumbnailUrl,
        mediaType: postMeta.mediaType ?? 'none',
        publishedAt:
          postMeta.publishedAt ?? latest.platformCreatedAt.toISOString(),
        platformPostUrl: postMeta.platformPostUrl,
      },
      latestCommenter: {
        handle: latest.authorHandle ?? 'unknown',
        displayName:
          latest.authorDisplayName ?? latest.authorHandle ?? 'Unknown',
        avatarUrl: latest.authorAvatarUrl ?? undefined,
      },
      status: this.deriveThreadStatus(items),
      lastCommentText: latest.text ?? '',
      contentRedacted: isContentRedacted(latest),
      lastCommentAt: latest.platformCreatedAt.toISOString(),
      unreadCount: unread,
      totalCommentCount: items.length,
      rootComments,
    };
  }

  /**
   * Resolve the post snapshot (caption / thumbnail / etc) from a thread's rows.
   *
   * Post info is denormalized into `inbox_items.metadata.post` by the poller +
   * webhook handlers. Our own replies (created via `reply` / `commentOnPost`)
   * don't get a postSnapshot, so a thread whose latest row is our reply would
   * be missing thumbnail/caption if we naively read `latest.metadata.post`.
   *
   * Scan every row and return the FIRST non-empty postMeta — keeps the
   * thumbnail rendering correct after we post a reply.
   */
  private resolvePostMeta(
    items: InboxItem[],
  ): Partial<CommentThreadSummary['post']> {
    for (const item of items) {
      const meta = item.metadata ?? {};
      const post = meta.post as
        | Partial<CommentThreadSummary['post']>
        | undefined;
      if (
        post &&
        (post.caption ||
          post.thumbnailUrl ||
          post.platformPostUrl ||
          post.publishedAt ||
          post.mediaType)
      ) {
        return post;
      }
    }
    return {};
  }

  /** Build CommentNode tree from flat rows by walking platformParentId pointers. */
  private buildCommentTree(
    items: InboxItem[],
    authors?: Map<string, { id: string; name: string }>,
  ): CommentNodeDto[] {
    const byPlatformId = new Map<string, CommentNodeDto>();
    for (const item of items) {
      const itemMeta = item.metadata ?? {};
      byPlatformId.set(item.platformItemId, {
        repliedBy: this.resolveAuthor(item, authors),
        id: item.id,
        parentId: item.platformParentId,
        author: {
          handle: item.authorHandle?.trim() || 'unknown',
          displayName:
            item.authorDisplayName?.trim() ||
            item.authorHandle?.trim() ||
            'Unknown',
          avatarUrl: item.authorAvatarUrl ?? undefined,
        },
        text: item.text ?? '',
        contentRedacted: isContentRedacted(item),
        timestamp: item.platformCreatedAt.toISOString(),
        fromMe: item.fromMe,
        platformItemId: item.platformItemId,
        status: item.status,
        likeCount:
          typeof itemMeta.likeCount === 'number' ? itemMeta.likeCount : 0,
        isHidden: item.isHidden,
        replies: [],
      });
    }

    const roots: CommentNodeDto[] = [];
    for (const item of items) {
      const node = byPlatformId.get(item.platformItemId)!;
      if (item.platformParentId && byPlatformId.has(item.platformParentId)) {
        byPlatformId.get(item.platformParentId)!.replies.push(node);
      } else {
        roots.push(node);
      }
    }
    return roots;
  }

  // ==========================================================================
  // Reply  (platform dispatch implemented in Task 8; for now just records DB)
  // ==========================================================================

  /** Build the public CommentNodeDto shape from an `inbox_items` row. */
  private itemToNode(
    item: InboxItem,
    repliedBy?: { id: string; name: string },
  ): CommentNodeDto {
    const meta = item.metadata ?? {};
    return {
      repliedBy,
      id: item.id,
      parentId: item.platformParentId,
      author: {
        handle: item.authorHandle?.trim() || 'unknown',
        displayName:
          item.authorDisplayName?.trim() ||
          item.authorHandle?.trim() ||
          'Unknown',
        avatarUrl: item.authorAvatarUrl ?? undefined,
      },
      text: item.text ?? '',
      contentRedacted: isContentRedacted(item),
      timestamp: item.platformCreatedAt.toISOString(),
      fromMe: item.fromMe,
      platformItemId: item.platformItemId,
      status: item.status,
      likeCount: typeof meta.likeCount === 'number' ? meta.likeCount : 0,
      isHidden: item.isHidden,
      replies: [],
    };
  }

  /**
   * Reply to an existing comment (nested under it).
   * Dispatches to the platform adapter, then persists + emits.
   */
  async reply(
    workspaceId: string,
    userId: string,
    itemId: string,
    text: string,
    opts: SendOptions = {},
  ): Promise<CommentNodeDto> {
    await this.assertWorkspaceAccess(workspaceId, userId);

    const parent = await db.query.inboxItems.findFirst({
      where: and(
        eq(inboxItems.id, itemId),
        eq(inboxItems.workspaceId, workspaceId),
      ),
    });
    if (!parent) throw new NotFoundException('Comment not found');
    // A Threads @mention has no post: it is answered in place, keeping the
    // mention conversation's key.
    const isMention = parent.type === 'mention';
    if (!isMention && !parent.platformPostId) {
      throw new BadRequestException(
        'Cannot reply — parent comment has no associated post',
      );
    }

    const channel = await this.sendStep(() =>
      this.resolveChannel(parent.channelId, workspaceId, true),
    );
    const adapter = this.dispatcher.get(parent.platform);

    // YouTube's comments API enforces a 2-level depth — `parentId` MUST be a
    // top-level comment id. If the user is replying to a nested reply, walk
    // up to the top-level ancestor and reply there instead. (FB/IG also
    // flatten on display but their API accepts any depth, so no remap needed.
    // Bluesky/Mastodon/Threads support unlimited depth natively.)
    let apiParent = parent;
    if (parent.platform === 'youtube' && parent.platformParentId) {
      const topLevel = await db.query.inboxItems.findFirst({
        where: and(
          eq(inboxItems.channelId, parent.channelId),
          eq(inboxItems.platformItemId, parent.platformParentId),
        ),
      });
      if (topLevel) {
        this.logger.log(
          `YouTube reply: parent ${parent.platformItemId} is a nested reply; routing to top-level ${topLevel.platformItemId}`,
        );
        apiParent = topLevel;
      }
    }

    // One send at a time per conversation: the collision check, the platform
    // call and the row write share the lock, so the next sender's check sees
    // this row.
    // Keyed by the comment being answered: the collision check is per comment,
    // so replies to different comments on a busy post never queue.
    const lockKey = `${parent.channelId}:${parent.platformItemId}`;
    const { created, newRow, repliedAt, myIdentity } =
      await this.sendLock.withSendLock(lockKey, userId, async () => {
        if (opts.typingStartedAt && !opts.force) {
          await this.assertNoCommentCollision(
            workspaceId,
            parent,
            userId,
            opts.typingStartedAt,
          );
        }

        const created = await this.sendStep(() =>
          isMention
            ? adapter.replyToComment(
                channel,
                parent.platformItemId,
                parent.platformItemId,
                text,
              )
            : adapter.replyToComment(
                channel,
                apiParent.platformItemId,
                apiParent.platformPostId ?? parent.platformPostId!,
                text,
              ),
        );

        // From here on the reply is delivered (I1): no step below may fail
        // the call.
        // Use the channel's own identity for our reply row — gives the inbox UI
        // the actual handle/displayName instead of a placeholder "me"/"You".
        const myIdentity =
          (await this.afterDelivery('identity read', () =>
            this.loadMyIdentity(parent.channelId),
          )) ?? identityOfChannel(channel);
        const base = {
          workspaceId,
          channelId: parent.channelId,
          platform: parent.platform,
          platformItemId: created.platformItemId,
          authorPlatformId: channel.platformAccountId,
          authorHandle: myIdentity.handle,
          authorDisplayName: myIdentity.displayName,
          authorAvatarUrl: myIdentity.avatarUrl,
          text: created.text,
          fromMe: true,
          platformCreatedAt: created.platformCreatedAt,
          authoredByUserId: userId,
        };
        const newRow = await this.afterDelivery('reply row write', () =>
          isMention
            ? // Same generated thread_key as the mention it answers.
              this.upsertInboxItem(
                {
                  ...base,
                  platformParentId: parent.platformItemId,
                  isMention: false,
                  metadata: {
                    mentionRoot:
                      (parent.metadata as { mentionRoot?: string } | null)
                        ?.mentionRoot ?? parent.platformItemId,
                  },
                },
                'mention',
              )
            : this.upsertComment({
                ...base,
                platformParentId: created.platformParentId,
                platformPostId: parent.platformPostId!,
                ourPostId: parent.ourPostId,
              }),
        );

        // Mark the target as replied INSIDE the lock: the next sender's
        // collision check reads this row's replied_at, which is the only
        // signal for a YouTube nested reply (its row is stored under the
        // top-level comment, not under the target).
        // The reply is already delivered here: a failing bookkeeping write
        // must not turn into a 500 (the retry would post it twice). The
        // platform-reply rule (R5) marks the target on the next sync anyway.
        const repliedAt = new Date();
        try {
          await db
            .update(inboxItems)
            .set({
              status: 'replied',
              repliedByUserId: userId,
              repliedAt,
              updatedAt: repliedAt,
            })
            .where(eq(inboxItems.id, parent.id));
        } catch (err) {
          this.logger.error(
            `could not mark ${parent.id} replied after a delivered reply: ${errMsg(err)}`,
          );
        }
        return { created, newRow, repliedAt, myIdentity };
      });

    this.emitter.emit(workspaceId, 'inbox.item.updated', {
      id: parent.id,
      workspaceId,
      channelId: parent.channelId,
      changes: {
        status: 'replied',
        repliedAt: repliedAt.toISOString(),
        repliedByUserId: userId,
      },
    });

    void this.emitCounts(workspaceId);

    const intent: SyncIntent = {
      kind: 'outbound',
      userId,
      at: created.platformCreatedAt,
    };
    const row =
      newRow ??
      (await this.findOwnRow(parent.channelId, created.platformItemId));
    const repliedBy = await this.selfAuthorAfterDelivery(userId);
    if (!row) {
      await this.resyncUnrecorded(workspaceId, parent.threadKey, intent);
      return unrecordedNode(created, myIdentity, repliedBy);
    }
    await this.stampAuthor(row.id, userId);
    await this.syncAfterAction(workspaceId, parent.threadKey, intent);
    return this.itemToNode(row, repliedBy);
  }

  /**
   * Post a new top-level comment on a post (no parent comment).
   * threadKey = `<channelId>:<platformPostId>`.
   */
  async commentOnPost(
    workspaceId: string,
    userId: string,
    threadKey: string,
    text: string,
  ): Promise<CommentNodeDto> {
    await this.assertWorkspaceAccess(workspaceId, userId);

    const [channelIdStr, ...rest] = threadKey.split(':');
    const platformPostId = rest.join(':');
    const channelId = Number(channelIdStr);
    if (!Number.isFinite(channelId) || !platformPostId) {
      throw new BadRequestException('Invalid thread key');
    }

    const channelRow = await db.query.socialMediaChannels.findFirst({
      where: eq(socialMediaChannels.id, channelId),
    });
    if (!channelRow || channelRow.workspaceId !== workspaceId) {
      throw new NotFoundException('Channel not found in workspace');
    }

    const channel = await this.sendStep(() =>
      this.resolveChannel(channelId, workspaceId, true),
    );
    const adapter = this.dispatcher.get(
      channelRow.platform as SupportedPlatform,
    );

    const created = await this.sendStep(() =>
      adapter.commentOnPost(channel, platformPostId, text),
    );

    // From here on the comment is delivered (I1): no step below may fail the
    // call.
    const identity = identityOfChannel(channelRow);
    const newRow = await this.afterDelivery('comment row write', async () =>
      this.upsertComment({
        workspaceId,
        channelId,
        platform: channelRow.platform as SupportedPlatform,
        platformItemId: created.platformItemId,
        platformParentId: created.platformParentId,
        platformPostId,
        ourPostId: await this.findOurPostId(channelId, platformPostId),
        authorPlatformId: channelRow.platformAccountId,
        authorHandle: identity.handle,
        authorDisplayName: identity.displayName,
        authorAvatarUrl: identity.avatarUrl,
        text: created.text,
        fromMe: true,
        platformCreatedAt: created.platformCreatedAt,
        authoredByUserId: userId,
      }),
    );

    const intent: SyncIntent = {
      kind: 'outbound',
      userId,
      at: created.platformCreatedAt,
    };
    const row =
      newRow ?? (await this.findOwnRow(channelId, created.platformItemId));
    const repliedBy = await this.selfAuthorAfterDelivery(userId);
    if (!row) {
      await this.resyncUnrecorded(workspaceId, threadKey, intent);
      return unrecordedNode(created, identity, repliedBy);
    }
    await this.stampAuthor(row.id, userId);
    await this.syncAfterAction(workspaceId, row.threadKey ?? threadKey, intent);
    return this.itemToNode(row, repliedBy);
  }

  // ==========================================================================
  // Status update
  // ==========================================================================

  /**
   * Lightweight "mark as read" — flips only the `unread` inbound items in a
   * thread to `needs_reply` (acknowledged, no reply yet). Doesn't touch
   * `replied` / `done` rows. Triggered by frontend when the user opens a
   * conversation.
   */
  async markThreadRead(
    workspaceId: string,
    userId: string,
    threadKey: string,
  ): Promise<{ updatedCount: number }> {
    await this.assertWorkspaceAccess(workspaceId, userId);

    const [channelIdStr, ...rest] = threadKey.split(':');
    const platformPostId = rest.join(':');
    const channelId = Number(channelIdStr);
    if (!Number.isFinite(channelId) || !platformPostId) {
      throw new BadRequestException('Invalid thread key');
    }

    const updated = await db
      .update(inboxItems)
      .set({ status: 'needs_reply', updatedAt: new Date() })
      .where(
        and(
          eq(inboxItems.workspaceId, workspaceId),
          eq(inboxItems.channelId, channelId),
          eq(inboxItems.platformPostId, platformPostId),
          eq(inboxItems.status, 'unread'),
          eq(inboxItems.fromMe, false),
        ),
      )
      .returning({ id: inboxItems.id });

    if (updated.length === 0) return { updatedCount: 0 };

    for (const row of updated) {
      this.emitter.emit(workspaceId, 'inbox.item.updated', {
        id: row.id,
        workspaceId,
        channelId,
        changes: { status: 'needs_reply' },
      });
    }
    void this.emitCounts(workspaceId);
    await this.syncAfterAction(workspaceId, threadKey, { kind: 'refresh' });

    return { updatedCount: updated.length };
  }

  async updateThreadStatus(
    workspaceId: string,
    userId: string,
    threadKey: string,
    status: InboxItemStatus,
  ): Promise<{ updatedCount: number }> {
    await this.assertWorkspaceAccess(workspaceId, userId);

    const [channelIdStr, ...rest] = threadKey.split(':');
    const platformPostId = rest.join(':');
    const channelId = Number(channelIdStr);
    if (!Number.isFinite(channelId) || !platformPostId) {
      throw new BadRequestException('Invalid thread key');
    }

    const updated = await db
      .update(inboxItems)
      .set({ status, updatedAt: new Date() })
      .where(
        and(
          eq(inboxItems.workspaceId, workspaceId),
          eq(inboxItems.channelId, channelId),
          eq(inboxItems.platformPostId, platformPostId),
        ),
      )
      .returning({ id: inboxItems.id });

    // One bulk event per item — frontend will collapse via React Query invalidation.
    for (const row of updated) {
      this.emitter.emit(workspaceId, 'inbox.item.updated', {
        id: row.id,
        workspaceId,
        channelId,
        changes: { status },
      });
    }

    void this.emitCounts(workspaceId);
    // No status follows the item rows any more (0111): a plain refresh.
    await this.syncAfterAction(workspaceId, threadKey, { kind: 'refresh' });

    return { updatedCount: updated.length };
  }

  async updateStatus(
    workspaceId: string,
    userId: string,
    itemId: string,
    status: InboxItemStatus,
  ): Promise<InboxItem> {
    await this.assertWorkspaceAccess(workspaceId, userId);

    const [updated] = await db
      .update(inboxItems)
      .set({ status, updatedAt: new Date() })
      .where(
        and(eq(inboxItems.id, itemId), eq(inboxItems.workspaceId, workspaceId)),
      )
      .returning();

    if (!updated) throw new NotFoundException('Comment not found');

    this.emitter.emit(workspaceId, 'inbox.item.updated', {
      id: updated.id,
      workspaceId: updated.workspaceId,
      channelId: updated.channelId,
      changes: { status: updated.status },
    });

    // Counts shifted — emit refreshed counts so the channels pane updates.
    void this.emitCounts(workspaceId);
    // No status follows the item rows any more (0111): a plain refresh.
    await this.syncAfterAction(workspaceId, updated.threadKey, {
      kind: 'refresh',
    });

    return updated;
  }

  // ==========================================================================
  // Counts (channel badges + smart folders)
  // ==========================================================================

  async getCounts(workspaceId: string, userId: string): Promise<InboxCounts> {
    await this.assertWorkspaceAccess(workspaceId, userId);
    return this.computeCounts(workspaceId);
  }

  private computeCounts(workspaceId: string): Promise<InboxCounts> {
    return computeLegacyCounts(db, workspaceId);
  }

  // ==========================================================================
  // Delete (Phase 2.3) — for messages/comments authored by us only.
  // ==========================================================================

  async deleteDm(
    workspaceId: string,
    userId: string,
    itemId: string,
  ): Promise<{ success: true; deletedAt: string }> {
    await this.assertWorkspaceAccess(workspaceId, userId);

    const row = await db.query.inboxItems.findFirst({
      where: and(
        eq(inboxItems.id, itemId),
        eq(inboxItems.workspaceId, workspaceId),
      ),
    });
    if (!row) throw new NotFoundException('Message not found');
    if (row.type !== 'dm') {
      throw new BadRequestException('Item is not a DM');
    }
    if (!row.fromMe) {
      throw new ForbiddenException('Can only delete your own DMs');
    }
    if (!row.conversationId) {
      throw new BadRequestException('DM row missing conversationId');
    }

    const platform = row.platform;
    if (!this.dispatcher.supportsDm(platform)) {
      throw new BadRequestException(`DM not supported on ${platform}`);
    }
    const adapter = this.dispatcher.getDm(platform);

    if (!adapter.deleteDm) {
      throw new BadRequestException(
        `Delete DM is not supported on ${platform}`,
      );
    }

    const channel = await this.resolveChannel(row.channelId, workspaceId);

    // A send that went out as several platform messages (one per photo, a
    // voice note and its text) is one row: every part goes. Parts deleted by
    // an earlier, partly failed attempt are skipped, so a retry can finish.
    const conversationId = row.conversationId;
    const parts = [
      ...new Set([row.platformItemId, ...platformAliasesOf(row.metadata)]),
    ];
    const gone = new Set(
      deletedPartIdsOf(row.metadata).filter((id) => parts.includes(id)),
    );
    let firstError: unknown = null;
    for (const id of parts) {
      if (gone.has(id)) continue;
      try {
        await adapter.deleteDm(channel, conversationId, id);
        gone.add(id);
      } catch (err) {
        // Already gone on the platform is what a delete wants: without this
        // a retry would fail on that part forever.
        if (isPlatformMessageGone(platform, err)) {
          gone.add(id);
          continue;
        }
        this.logger.error(
          `Delete DM failed (channel=${row.channelId}, item=${row.platformItemId}, part=${id}): ${errMsg(err)}`,
        );
        firstError ??= err;
      }
    }
    if (gone.size < parts.length) {
      // Nothing went: the platform's own reason, as before.
      if (gone.size === 0) {
        throw new BadRequestException(
          `Platform refused delete: ${errMsg(firstError)}`,
        );
      }
      // Some went: the row stays (the rest is still on the platform) and
      // remembers which parts are gone.
      const deletedPartIds = parts.filter((id) => gone.has(id));
      try {
        await db
          .update(inboxItems)
          .set({
            metadata: sql`coalesce(${inboxItems.metadata}, '{}'::jsonb) || ${JSON.stringify({ deletedPartIds })}::jsonb`,
            updatedAt: new Date(),
          })
          .where(eq(inboxItems.id, row.id));
      } catch (err) {
        this.logger.error(
          `Recording deleted parts of ${row.id} failed: ${errMsg(err)}`,
        );
      }
      throw new InboxSendError(HttpStatus.BAD_GATEWAY, {
        code: 'PLATFORM_ERROR',
        message: `Deleted ${gone.size} of ${parts.length} parts; try again.`,
        retryable: true,
      });
    }

    const now = new Date();
    await db
      .update(inboxItems)
      .set({
        status: 'done',
        text: '[deleted]',
        metadata: {
          ...(row.metadata ?? {}),
          deletedAt: now.toISOString(),
          deletedByUserId: userId,
        },
        updatedAt: now,
      })
      .where(eq(inboxItems.id, row.id));

    this.emitter.emit(workspaceId, 'inbox.item.updated', {
      id: row.id,
      workspaceId,
      channelId: row.channelId,
      changes: { status: 'done' },
    });
    void this.emitCounts(workspaceId);
    await this.syncAfterAction(workspaceId, row.threadKey, {
      kind: 'refresh',
    });

    return { success: true, deletedAt: now.toISOString() };
  }

  // ==========================================================================
  // React to / edit a DM (Phase D). Both need `inbox:reply` (the route).
  // ==========================================================================

  /**
   * Set (an emoji) or remove (null) our reaction to a DM, ours or theirs, on
   * the platform, then store it as `metadata.reactions.me`. The same emoji
   * again, or removing none, changes nothing. Returns the row as it stands.
   */
  async reactToDm(
    workspaceId: string,
    userId: string,
    threadKey: string,
    itemId: string,
    rawEmoji: string | null,
  ): Promise<InboxItem> {
    await this.assertWorkspaceAccess(workspaceId, userId);
    // Read the way storage reads it, before anything reaches the platform: a
    // reaction the platform took but storage could not keep could never be
    // taken away again.
    const emoji = normalizeReactionEmoji(rawEmoji);
    if (emoji === undefined) throw new BadRequestException(UNUSABLE_EMOJI);
    const row = await this.loadDmOfThread(workspaceId, threadKey, itemId);
    const conversationId = row.conversationId!;

    const adapter = this.dmAdapterOf(row.platform);
    if (!DM_REACTION_PLATFORMS.has(row.platform) || !adapter?.reactToDm) {
      throw new BadRequestException(
        `${platformLabelOf(row.platform)} doesn't support reactions here.`,
      );
    }
    if (isDeletedDm(row) || !hasPlatformId(row)) {
      throw new BadRequestException(CANNOT_REACT);
    }
    const previous = myReactionOf(row);
    if ((emoji ?? undefined) === previous) return row;

    const reactions = this.requireReactions();
    const channel = await this.sendStep(() =>
      this.resolveChannel(row.channelId, workspaceId, true),
    );
    // A WhatsApp / Messenger / Instagram reaction is a message: it needs the
    // same open window as a send.
    const lastIncomingAt = await this.lastIncomingAtOf(
      workspaceId,
      row.channelId,
      conversationId,
    );
    const windowState = await this.sendStep(() =>
      adapter.getReplyWindowState(channel, conversationId, lastIncomingAt),
    );
    if (!windowState.canReply) {
      throw new ReplyWindowClosedError(
        windowState.reason ?? 'Cannot reply to this conversation right now',
      );
    }

    await this.sendStep(() =>
      this.onPlatformMessage(row.platform, () =>
        adapter.reactToDm!(
          channel,
          conversationId,
          row.platformItemId,
          emoji,
          previous,
        ),
      ),
    );
    const stored = await reactions.applyReaction({
      channelId: row.channelId,
      targetPlatformItemId: row.platformItemId,
      actorKey: 'me',
      emoji,
      // Telegram message ids are unique per chat only.
      conversationId,
    });
    if (!stored) {
      this.logger.warn(
        `reaction on ${row.id} reached the platform but no row took it`,
      );
    }
    return this.loadItemForResponse(workspaceId, row.id);
  }

  /**
   * Edit the text of our own text-only DM on a platform that edits
   * (DM_EDIT_PLATFORMS): the platform first, then the row's text and
   * `metadata.editedAt`. The same text changes nothing. Returns the row as
   * it stands.
   */
  async editDm(
    workspaceId: string,
    userId: string,
    threadKey: string,
    itemId: string,
    text: string,
  ): Promise<InboxItem> {
    await this.assertWorkspaceAccess(workspaceId, userId);
    const row = await this.loadDmOfThread(workspaceId, threadKey, itemId);
    const conversationId = row.conversationId!;

    if (!row.fromMe || isDeletedDm(row) || !hasPlatformId(row)) {
      throw new BadRequestException(CANNOT_EDIT);
    }
    const adapter = this.dmAdapterOf(row.platform);
    if (!DM_EDIT_PLATFORMS.has(row.platform) || !adapter?.editDm) {
      throw new BadRequestException(
        `${platformLabelOf(row.platform)} doesn't let you edit a sent message.`,
      );
    }
    if (!isTextOnlyDm(row)) throw new BadRequestException(TEXT_ONLY_EDIT);
    if (text === row.text) return row;

    const reactions = this.requireReactions();
    const channel = await this.sendStep(() =>
      this.resolveChannel(row.channelId, workspaceId, true),
    );
    await this.sendStep(() =>
      this.onPlatformMessage(row.platform, () =>
        adapter.editDm!(channel, conversationId, row.platformItemId, text),
      ),
    );

    const now = new Date();
    const [updated] = await db
      .update(inboxItems)
      .set({
        text,
        metadata: sql`coalesce(${inboxItems.metadata}, '{}'::jsonb) || ${JSON.stringify({ editedAt: now.toISOString() })}::jsonb`,
        updatedAt: now,
      })
      .where(
        and(
          eq(inboxItems.id, row.id),
          // Deleted meanwhile (here or on the platform): never revived.
          sql`(${inboxItems.metadata}->>'deletedAt') IS NULL`,
        ),
      )
      .returning();

    this.emitter.emit(workspaceId, 'inbox.item.updated', {
      id: row.id,
      workspaceId,
      channelId: row.channelId,
      changes: {},
    });
    await reactions.notifyChanged(row.channelId, row.platformItemId);
    // The list shows the last message's text.
    await this.syncAfterAction(workspaceId, row.threadKey, { kind: 'refresh' });
    return updated ?? this.loadItemForResponse(workspaceId, row.id);
  }

  /**
   * Runs a platform call on one stored message. The platform saying that
   * message is gone becomes a non-retryable 400: a retry can never succeed.
   */
  private async onPlatformMessage<T>(
    platform: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (isPlatformMessageGone(platform, err)) {
        throw new PlatformMessageGoneError(platformLabelOf(platform));
      }
      throw err;
    }
  }

  /** The DM `itemId` of this thread in this workspace; 404 otherwise. */
  private async loadDmOfThread(
    workspaceId: string,
    threadKey: string,
    itemId: string,
  ): Promise<InboxItem> {
    const { channelId, conversationId } = this.decodeDmThreadKey(threadKey);
    const row = await db.query.inboxItems.findFirst({
      where: and(
        eq(inboxItems.id, itemId),
        eq(inboxItems.workspaceId, workspaceId),
      ),
    });
    if (
      !row ||
      row.type !== 'dm' ||
      row.channelId !== channelId ||
      row.conversationId !== conversationId
    ) {
      throw new NotFoundException('Message not found');
    }
    return row;
  }

  private dmAdapterOf(platform: string) {
    const p = platform as SupportedPlatform;
    return this.dispatcher.supportsDm(p) ? this.dispatcher.getDm(p) : null;
  }

  private requireReactions(): InboxReactionsService {
    if (!this.reactions) {
      throw new Error('InboxReactionsService is not provided');
    }
    return this.reactions;
  }

  /** When the customer last wrote in this conversation (live rows only). */
  private async lastIncomingAtOf(
    workspaceId: string,
    channelId: number,
    conversationId: string,
  ): Promise<Date | null> {
    const [last] = await db
      .select({ at: inboxItems.platformCreatedAt })
      .from(inboxItems)
      .where(
        and(
          eq(inboxItems.workspaceId, workspaceId),
          eq(inboxItems.channelId, channelId),
          eq(inboxItems.conversationId, conversationId),
          eq(inboxItems.fromMe, false),
          notImported(),
        ),
      )
      .orderBy(desc(inboxItems.platformCreatedAt))
      .limit(1);
    return last?.at ?? null;
  }

  // ==========================================================================
  // Archive whole conversation / thread (soft "delete" from the inbox only).
  // Stamps archivedAt on every row of the conversation. Platform messages are
  // untouched. A new incoming message (un-archived row) makes it reappear.
  // ==========================================================================

  async archiveDmConversation(
    workspaceId: string,
    userId: string,
    threadKey: string,
  ): Promise<{ success: true; archivedCount: number }> {
    await this.assertWorkspaceAccess(workspaceId, userId);
    const { channelId, conversationId } = this.decodeDmThreadKey(threadKey);

    const now = new Date();
    const updated = await db
      .update(inboxItems)
      .set({ archivedAt: now, updatedAt: now })
      .where(
        and(
          eq(inboxItems.workspaceId, workspaceId),
          eq(inboxItems.channelId, channelId),
          eq(inboxItems.conversationId, conversationId),
          eq(inboxItems.type, 'dm'),
          isNull(inboxItems.archivedAt),
        ),
      )
      .returning({ id: inboxItems.id });

    void this.emitCounts(workspaceId);
    await this.syncAfterAction(workspaceId, threadKey, { kind: 'refresh' });
    return { success: true, archivedCount: updated.length };
  }

  async archiveCommentThread(
    workspaceId: string,
    userId: string,
    threadKey: string,
  ): Promise<{ success: true; archivedCount: number }> {
    await this.assertWorkspaceAccess(workspaceId, userId);

    const [channelIdStr, ...rest] = threadKey.split(':');
    const platformPostId = rest.join(':');
    const channelId = Number(channelIdStr);
    if (!Number.isFinite(channelId) || !platformPostId) {
      throw new BadRequestException('Invalid thread key');
    }

    const now = new Date();
    const updated = await db
      .update(inboxItems)
      .set({ archivedAt: now, updatedAt: now })
      .where(
        and(
          eq(inboxItems.workspaceId, workspaceId),
          eq(inboxItems.channelId, channelId),
          eq(inboxItems.platformPostId, platformPostId),
          eq(inboxItems.type, 'comment'),
          isNull(inboxItems.archivedAt),
        ),
      )
      .returning({ id: inboxItems.id });

    void this.emitCounts(workspaceId);
    await this.syncAfterAction(workspaceId, threadKey, { kind: 'refresh' });
    return { success: true, archivedCount: updated.length };
  }

  /**
   * Fire-and-forget counts emit after mutations. The realtime service
   * debounces and emits both the legacy and the new counts event.
   */
  private emitCounts(workspaceId: string): void {
    this.realtime.countsChanged(workspaceId);
  }

  // ==========================================================================
  // Ingest (used by webhooks + polling worker)
  // ==========================================================================

  /**
   * Everything `syncThread` reads from an item (thread key, direction, author
   * block, post snapshot, status, hidden flag, text), BEFORE an upsert. Compared
   * against the merged row so a re-poll that fills any of them resyncs, while
   * one that only refreshed a like counter does not.
   */
  private async readExistingIngestKey(
    channelId: number,
    platformItemId: string,
  ): Promise<IngestFingerprint | undefined> {
    const [existing] = await db
      .select({
        threadKey: inboxItems.threadKey,
        fromMe: inboxItems.fromMe,
        authorDisplayName: inboxItems.authorDisplayName,
        authorHandle: inboxItems.authorHandle,
        authorAvatarUrl: inboxItems.authorAvatarUrl,
        authorPlatformId: inboxItems.authorPlatformId,
        authoredByUserId: inboxItems.authoredByUserId,
        platformParentId: inboxItems.platformParentId,
        ourPostId: inboxItems.ourPostId,
        status: inboxItems.status,
        isHidden: inboxItems.isHidden,
        text: inboxItems.text,
        postCaption: sql<
          string | null
        >`${inboxItems.metadata}->'post'->>'caption'`,
        postThumbnail: sql<
          string | null
        >`${inboxItems.metadata}->'post'->>'thumbnailUrl'`,
      })
      .from(inboxItems)
      .where(
        and(
          eq(inboxItems.channelId, channelId),
          eq(inboxItems.platformItemId, platformItemId),
        ),
      )
      .limit(1);
    return existing;
  }

  /**
   * R1: every ingest ends here. Runs AFTER the upsert committed (D1: the sync
   * opens its own transaction). A re-poll that changed nothing syncThread reads
   * needs no sync. Each step has its own try: a failed R5 or rekey must not skip
   * the sync, and a failed sync is queued for a retry (never left stale).
   */
  private async syncAfterIngest(
    row: InboxItem,
    isInsert: boolean,
    before: IngestFingerprint | undefined,
  ): Promise<void> {
    const key = row.threadKey;
    if (!key) return;
    const keyMoved = !!before?.threadKey && before.threadKey !== key;
    // `!before && !isInsert`: another writer inserted between our pre-read and
    // the upsert, so its sync may have run before this merge committed.
    const changed =
      isInsert ||
      !before ||
      ingestFingerprintDiffers(before, fingerprintOf(row));
    if (!changed) return;

    // R5: a reply made on the platform itself (no teammate authored it)
    // answers what it replies to. Runs BEFORE the sync so the lifecycle sees
    // the inbound as answered. Also fires when a merge flips from_me to true
    // (the Facebook webhook echo of a Page comment, corrected by the poll) or
    // when the parent only became known on this merge.
    const becameOurs = isInsert || !before || !before.fromMe;
    const parentLearned =
      !before || (before.platformParentId == null && !!row.platformParentId);
    if (row.fromMe && !row.authoredByUserId && (becameOurs || parentLearned)) {
      try {
        await this.markRepliedOnPlatform(row);
      } catch (err) {
        this.logger.error(
          `R5 reply stamp failed for item ${row.id}: ${errMsg(err)}`,
        );
      }
    }

    if (keyMoved && before?.threadKey) {
      try {
        // R3: a mention that turned out to be a comment on a known post. Our
        // replies to it follow, then the conversation (notes, scheduled) moves.
        if (
          before.threadKey.includes(':mention:') &&
          row.type === 'comment' &&
          row.platformPostId
        ) {
          await db
            .update(inboxItems)
            .set({ platformPostId: row.platformPostId })
            .where(
              and(
                eq(inboxItems.channelId, row.channelId),
                sql`${inboxItems.metadata}->>'mentionRoot' = ${row.platformItemId}`,
              ),
            );
        }
        await this.conversationSync.rekey(
          row.workspaceId,
          before.threadKey,
          key,
        );
      } catch (err) {
        // Retried from the queue (idempotent). The old conversation keeps its
        // notes, assignment and scheduled replies meanwhile: syncThread never
        // deletes an emptied conversation that still carries them.
        this.logger.error(
          `rekey ${before.threadKey} -> ${key} failed for item ${row.id}, queued for retry: ${errMsg(err)}`,
        );
        await this.resync.enqueueRekey(row.workspaceId, before.threadKey, key);
      }
    }

    let conversationId: string | null = null;
    let intent: SyncIntent = { kind: 'refresh' };
    try {
      // A row a teammate authored (a NEW Slack start-DM or Maestro send, or an
      // authored send that just merged onto its own webhook echo) is an
      // outbound by that teammate, not a reply made on the platform.
      const gainedAuthor = !isInsert && !!before && !before.authoredByUserId;
      if (row.fromMe && row.authoredByUserId && (isInsert || gainedAuthor)) {
        intent = {
          kind: 'outbound',
          userId: row.authoredByUserId,
          at: row.platformCreatedAt,
        };
      }
      const result = await this.conversationSync.syncThread(
        row.workspaceId,
        key,
        intent,
      );
      conversationId = result.conversationId;
    } catch (err) {
      this.logger.error(
        `conversation sync failed for ${key} (item ${row.id}), queued for retry: ${errMsg(err)}`,
      );
      // The intent travels with the job: a retried first sync of a
      // teammate-started thread must not land Done via platform.
      if (intent.kind === 'outbound') {
        await this.resync.enqueue(row.workspaceId, key, intent);
      } else {
        await this.resync.enqueue(row.workspaceId, key);
      }
      return;
    }

    if (isInsert && conversationId) {
      try {
        await this.emitTimelineAppended(row, conversationId);
      } catch (err) {
        this.logger.error(
          `timeline event failed for item ${row.id}: ${errMsg(err)}`,
        );
      }
    }

    // R7: a brand-new inbound row is news. Only reached after a successful
    // sync (no conversationId otherwise; the conversation notifies on its next
    // item). Merges, our own rows and moderation-hidden rows are not news.
    // Fire-and-forget, after commit (D1): ingest never waits on or fails for it.
    if (isInsert && conversationId && !row.fromMe && !row.isHidden) {
      this.fireNewInbound(row, conversationId);
    }
  }

  private fireNewInbound(row: InboxItem, conversationId: string): void {
    try {
      void Promise.resolve(
        this.notify.newInbound({
          workspaceId: row.workspaceId,
          conversationId,
          authorName: row.authorDisplayName || row.authorHandle || 'Someone',
          platformCreatedAt: row.platformCreatedAt,
        }),
      ).catch((err) =>
        this.logger.error(
          `new-inbound notification failed for item ${row.id}: ${errMsg(err)}`,
        ),
      );
    } catch (err) {
      this.logger.error(
        `new-inbound notification failed for item ${row.id}: ${errMsg(err)}`,
      );
    }
  }

  private async markRepliedOnPlatform(row: InboxItem): Promise<void> {
    if (row.type === 'dm') {
      if (!row.threadKey) return;
      await db
        .update(inboxItems)
        .set({ repliedAt: row.platformCreatedAt })
        .where(
          and(
            eq(inboxItems.workspaceId, row.workspaceId),
            sql`${inboxItems.threadKey} = ${row.threadKey}`,
            eq(inboxItems.fromMe, false),
            isNull(inboxItems.repliedAt),
            sql`${inboxItems.platformCreatedAt} <= ${row.platformCreatedAt}`,
          ),
        );
      return;
    }
    if (!row.platformParentId) return;
    await db
      .update(inboxItems)
      .set({ repliedAt: row.platformCreatedAt })
      .where(
        and(
          eq(inboxItems.channelId, row.channelId),
          eq(inboxItems.platformItemId, row.platformParentId),
          eq(inboxItems.fromMe, false),
          isNull(inboxItems.repliedAt),
          sql`${inboxItems.platformCreatedAt} <= ${row.platformCreatedAt}`,
        ),
      );
  }

  private async emitTimelineAppended(
    row: InboxItem,
    conversationId: string,
  ): Promise<void> {
    if (row.type !== 'dm') {
      this.realtime.timelineAppended(
        row.workspaceId,
        conversationId,
        null,
        row.id,
      );
      return;
    }
    let sentBy: { id: string; name: string; avatarUrl: string | null } | null =
      null;
    const [author, replyTo] = await Promise.all([
      row.authoredByUserId
        ? db.query.users.findFirst({
            where: eq(users.id, row.authoredByUserId),
            columns: { id: true, name: true, avatarUrl: true },
          })
        : undefined,
      // The quote the timeline shows, so the open chat needs no refetch. A
      // failed lookup sends the entry without one (a refetch fills it in)
      // rather than no entry at all.
      loadDmReplyTo(db, row.workspaceId, row).catch((err) => {
        this.logger.warn(
          `reply quote lookup failed for item ${row.id}: ${errMsg(err)}`,
        );
        return undefined;
      }),
    ]);
    if (author)
      sentBy = {
        id: author.id,
        name: author.name ?? '',
        avatarUrl: author.avatarUrl,
      };
    // Per-viewer flags come from the detail call, so the broadcast is neutral.
    const entry = messageEntryOf(row, sentBy, false);
    if (replyTo !== undefined) entry.replyTo = replyTo;
    this.realtime.timelineAppended(
      row.workspaceId,
      conversationId,
      entry,
      null,
    );
  }

  /**
   * Upsert a comment row. Idempotent via the (channelId, platformItemId)
   * unique constraint — webhook redelivery + polling won't dup.
   */
  async upsertComment(input: UpsertCommentInput): Promise<InboxItem | null> {
    return this.upsertInboxItem(input, 'comment');
  }

  /**
   * Upsert an @mention row (Threads mentions API). Identical dedup + merge
   * behavior to `upsertComment`, but flagged is_mention=true and inserted as
   * type='mention' with no post linkage. If the same platform item was already
   * ingested as a comment on our post, the conflict merge keeps type='comment'
   * (post grouping) while setting is_mention=true — so it shows in both tabs.
   */
  async upsertMention(input: UpsertMentionInput): Promise<InboxItem | null> {
    return this.upsertInboxItem(
      { ...input, platformPostId: undefined, ourPostId: null },
      'mention',
    );
  }

  /** Shared upsert logic for `upsertComment` and `upsertMention`. */
  private async upsertInboxItem(
    input: UpsertCommentInput,
    itemType: InboxItemType,
  ): Promise<InboxItem | null> {
    const metadata: Record<string, any> = { ...(input.metadata ?? {}) };
    if (input.postSnapshot) metadata.post = input.postSnapshot;
    if (typeof input.likeCount === 'number') {
      metadata.likeCount = input.likeCount;
    }

    const values: NewInboxItem = {
      workspaceId: input.workspaceId,
      channelId: input.channelId,
      platform: input.platform,
      type: itemType,
      platformItemId: input.platformItemId,
      platformParentId: input.platformParentId ?? null,
      platformPostId: input.platformPostId ?? null,
      ourPostId: input.ourPostId ?? null,
      authorPlatformId: input.authorPlatformId ?? null,
      authorHandle: input.authorHandle ?? null,
      authorDisplayName: input.authorDisplayName ?? null,
      authorAvatarUrl: input.authorAvatarUrl ?? null,
      text: input.text,
      status: input.fromMe ? 'replied' : 'unread',
      fromMe: input.fromMe ?? false,
      isMention: input.isMention ?? itemType === 'mention',
      platformCreatedAt: input.platformCreatedAt,
      metadata,
      // Only ever set on our own rows; an ingested row was written by someone
      // outside the workspace and has no teammate to attribute.
      authoredByUserId: input.fromMe ? (input.authoredByUserId ?? null) : null,
    };

    // ON CONFLICT: insert wins for new rows; on collision we merge author
    // fields via COALESCE so a re-poll that surfaces previously-missing
    // metadata (e.g. Threads conversation API later returning a `from` block
    // that the original poll missed) auto-fixes existing "Unknown" rows
    // without needing a manual cleanup. Status / text are NOT overwritten —
    // those are user-mutable, first writer wins.
    //
    // The avatar is the exception: a non-null EXCLUDED wins, so a re-poll
    // replaces an expired CDN URL; null still keeps the stored one.
    //
    // RETENTION HAZARD: COALESCE(existing, EXCLUDED) means that once
    // YoutubeRetentionService (src/inbox/services/youtube-retention.service.ts)
    // nulls a YouTube row's author_platform_id / author_handle /
    // author_display_name / author_avatar_url, the NEXT poll that re-fetches
    // that same comment resurrects every one of those fields from EXCLUDED —
    // `text` is the only author-identifying field safe here, because it is
    // not part of this SET clause. This is harmless TODAY only because a
    // comment can't be re-polled once its video has aged past the cold-tier
    // cutoff in `src/inbox/utils/youtube-inbox-tier.util.ts` (default 30
    // days), which lines up with the retention window. That dependency is
    // NOT enforced by any code — raising the cold cutoff, adding a backfill
    // job, or re-ingesting via a different path would silently resurrect
    // wiped identifiers. If you change that cutoff, re-check this comment.
    //
    // `platformPostId` prefers a non-null EXCLUDED value (COALESCE) so adapters
    // can re-canonicalize it (e.g. Bluesky remapping a chained-reply URI to the
    // root) while a linkage-less mentions re-poll can't null out a comment's
    // post id. `type` upgrades toward 'comment' — see the set clause below.
    const before = await this.readExistingIngestKey(
      input.channelId,
      input.platformItemId,
    );
    const inserted = await db
      .insert(inboxItems)
      .values(values)
      .onConflictDoUpdate({
        target: [inboxItems.channelId, inboxItems.platformItemId],
        set: {
          // A Threads reply that @mentions us is returned by BOTH the comment
          // poll (type='comment', post-linked) and the mentions poll
          // (type='mention', no linkage) under ONE platform_item_id, so they
          // collapse into a single row. The comment classification wins — it
          // carries the post thread context — so `type` only upgrades toward
          // 'comment', never downgrades. A pure mention the comment poll never
          // sees stays type='mention' and surfaces only in the Mentions tab.
          type: sql`CASE WHEN EXCLUDED."type" = 'comment' THEN 'comment' ELSE ${inboxItems.type} END`,
          platformPostId: sql`COALESCE(EXCLUDED.platform_post_id, ${inboxItems.platformPostId})`,
          platformParentId: sql`COALESCE(EXCLUDED.platform_parent_id, ${inboxItems.platformParentId})`,
          authorPlatformId: sql`COALESCE(${inboxItems.authorPlatformId}, EXCLUDED.author_platform_id)`,
          authorHandle: sql`COALESCE(${inboxItems.authorHandle}, EXCLUDED.author_handle)`,
          authorDisplayName: sql`COALESCE(${inboxItems.authorDisplayName}, EXCLUDED.author_display_name)`,
          // A fresh avatar wins (Meta's URLs expire, a Discord hash changes);
          // null keeps the stored one.
          authorAvatarUrl: sql`COALESCE(EXCLUDED.author_avatar_url, ${inboxItems.authorAvatarUrl})`,
          // fromMe can only upgrade false→true (never downgrade): if a later
          // poll discovers it's actually our reply, mark it as such.
          fromMe: sql`${inboxItems.fromMe} OR EXCLUDED.from_me`,
          // An existing author is never wiped; an authored send that merges
          // onto its own webhook echo gains its author.
          authoredByUserId: sql`COALESCE(${inboxItems.authoredByUserId}, EXCLUDED.authored_by_user_id)`,
          // mention-ness only upgrades false→true: once the mentions poll flags
          // an item as @mentioning us it stays flagged, even when the comment
          // poll re-ingests the same row with is_mention=false.
          isMention: sql`${inboxItems.isMention} OR EXCLUDED.is_mention`,
          // jsonb `||` does a shallow merge with the right side winning on
          // duplicate keys — so likeCount (and any other transient counters)
          // refresh every poll, while post snapshot survives because the new
          // metadata typically doesn't carry one for our own replies and
          // null-overwrite isn't a thing in `||`.
          metadata: sql`${inboxItems.metadata} || EXCLUDED.metadata`,
          updatedAt: new Date(),
        },
      })
      .returning(returningWithInserted);

    if (inserted.length === 0) return null;
    const { inserted: isInsert, ...row } = inserted[0];

    // R1: the write above is committed (no transaction is open here), so the
    // conversation sync may open its own.
    await this.syncAfterIngest(row, isInsert, before);

    // Distinguish "truly new" from "merged update" — only emit + count `new`
    // when this was the first time we saw this comment. Cheap proxy: createdAt
    // equals updatedAt within a few ms means it was just inserted.
    const wasNewInsert =
      Math.abs(row.createdAt.getTime() - row.updatedAt.getTime()) < 1000;
    // Emit for brand-new items, and also when the mentions poll re-attaches an
    // is_mention flag to an already-ingested comment row (an UPDATE, not a new
    // insert). Without the latter, a reply we only learned was a @mention from
    // the poll would never nudge the Mentions tab to refetch. getMentions is
    // since-based, so a given mention flips ~once — no re-emit spam.
    if (!wasNewInsert && itemType !== 'mention') return null;

    this.emitter.emit(input.workspaceId, 'inbox.item.created', {
      id: row.id,
      workspaceId: row.workspaceId,
      channelId: row.channelId,
      platform: row.platform,
      type: row.type,
      platformItemId: row.platformItemId,
      platformParentId: row.platformParentId,
      platformPostId: row.platformPostId,
      authorHandle: row.authorHandle,
      authorDisplayName: row.authorDisplayName,
      authorAvatarUrl: row.authorAvatarUrl,
      text: row.text,
      status: row.status,
      fromMe: row.fromMe,
      platformCreatedAt: row.platformCreatedAt.toISOString(),
    });

    void this.emitCounts(input.workspaceId);
    return row;
  }

  /**
   * Defensive cleanup — finds any inbox_items whose `platform_post_id` is
   * itself a `platform_item_id` of ANOTHER inbox_item in the same channel.
   * That's the unmistakable signature of "this comment URI was wrongly stored
   * as a post URI" — i.e. a chained-reply URI was treated as a separate post.
   *
   * Action: delete the misplaced rows. Next poll re-ingests them under the
   * canonical root URI (the Bluesky adapter now resolves that automatically).
   *
   * Idempotent + safe — only deletes rows whose post_id provably refers to
   * a comment in the same channel. Returns the number deleted.
   *
   * No membership check: destructive, so the only route that reaches it is
   * the super-admin one (InboxAdminController).
   */
  async cleanupOrphanedThreadKeysForWorkspace(
    workspaceId: string,
  ): Promise<{ deleted: number; channels: number[] }> {
    const result = await db.execute(sql`
      DELETE FROM inbox_items
      WHERE workspace_id = ${workspaceId}
        AND platform_post_id IS NOT NULL
        AND (channel_id, platform_post_id) IN (
          SELECT a.channel_id, a.platform_post_id
          FROM inbox_items a
          INNER JOIN inbox_items b
            ON a.channel_id = b.channel_id
           AND a.platform_post_id = b.platform_item_id
          WHERE a.workspace_id = ${workspaceId}
        )
      RETURNING channel_id, workspace_id, thread_key
    `);

    const rows = ((result as unknown as { rows?: unknown }).rows ??
      result ??
      []) as Array<{
      channel_id: number | string;
      workspace_id: string;
      thread_key: string | null;
    }>;
    const channels: number[] = Array.from(
      new Set(
        rows
          .map((r) => Number(r.channel_id))
          .filter((n): n is number => Boolean(n)),
      ),
    );

    if (rows.length > 0) {
      // Reset lastInboxPollAt for affected channels so the next poll has no
      // `since` filter and re-fetches the historical comments we just deleted.
      // Without this, the next poll's `since = lastInboxPollAt - 1min` would
      // exclude every old comment, leaving the inbox empty for that channel
      // until somebody posts something new.
      await db
        .update(socialMediaChannels)
        .set({ lastInboxPollAt: null, updatedAt: new Date() })
        .where(inArray(socialMediaChannels.id, channels));

      this.logger.log(
        `cleanupOrphanedThreadKeys: deleted ${rows.length} misplaced inbox_items rows + reset poll cursor on channels [${channels.join(',')}] in workspace ${workspaceId}`,
      );
    }

    // The deleted rows' conversations no longer match their items.
    const keys = rows
      .map((r) => r.thread_key)
      .filter((k): k is string => typeof k === 'string');
    if (keys.length > 0) {
      await this.resync.syncOrEnqueue(workspaceId, keys);
    }

    return { deleted: rows.length, channels };
  }

  /**
   * Phase 2.3 diagnostic — for each FB/IG channel in the workspace, query
   * Meta's `/{id}/subscribed_apps` to see what fields the channel is
   * actually subscribed to. Lets us tell "webhook is live" vs "polling
   * only" without guessing.
   */
  async getWebhookStatus(
    workspaceId: string,
    userId: string,
  ): Promise<{
    channels: Array<{
      channelId: number;
      platform: string;
      platformAccountId: string;
      subscribed: boolean;
      fields: string[];
      error?: string;
    }>;
  }> {
    await this.assertWorkspaceAccess(workspaceId, userId);

    const rows = await db
      .select({
        id: socialMediaChannels.id,
        platform: socialMediaChannels.platform,
        platformAccountId: socialMediaChannels.platformAccountId,
        workspaceId: socialMediaChannels.workspaceId,
      })
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.workspaceId, workspaceId),
          eq(socialMediaChannels.isActive, true),
          eq(socialMediaChannels.connectionStatus, 'connected'),
        ),
      );

    const out: Array<{
      channelId: number;
      platform: string;
      platformAccountId: string;
      subscribed: boolean;
      fields: string[];
      error?: string;
    }> = [];

    for (const r of rows) {
      if (r.platform !== 'facebook' && r.platform !== 'instagram') continue;
      try {
        const token = await this.channelService.getAccessToken(
          r.id,
          workspaceId,
        );
        if (r.platform === 'instagram') {
          const status =
            await this.instagramService.getWebhookSubscriptionStatus(
              r.platformAccountId,
              token,
            );
          out.push({
            channelId: r.id,
            platform: r.platform,
            platformAccountId: r.platformAccountId,
            subscribed: status.subscribed,
            fields: status.fields,
          });
        } else {
          // FB Page has the same endpoint shape
          const url = new URL(
            `https://graph.facebook.com/v18.0/${r.platformAccountId}/subscribed_apps?access_token=${encodeURIComponent(
              token,
            )}`,
          );
          const res = await fetch(url.toString());
          const data = (await res.json().catch(() => ({}))) as {
            data?: Array<{ subscribed_fields?: string[] }>;
          };
          const apps = data.data ?? [];
          out.push({
            channelId: r.id,
            platform: r.platform,
            platformAccountId: r.platformAccountId,
            subscribed: apps.length > 0,
            fields: apps[0]?.subscribed_fields ?? [],
          });
        }
      } catch (err) {
        out.push({
          channelId: r.id,
          platform: r.platform,
          platformAccountId: r.platformAccountId,
          subscribed: false,
          fields: [],
          error: (err as Error).message,
        });
      }
    }
    return { channels: out };
  }

  // ==========================================================================
  // Manual sync — enqueue a poll for every supported channel in the workspace
  // ==========================================================================

  async syncNow(
    workspaceId: string,
    userId: string,
  ): Promise<{
    queued: number;
    channels: number[];
    webhookActivated: number;
    webhookErrors: { channelId: number; reason: string }[];
  }> {
    await this.assertWorkspaceAccess(workspaceId, userId);

    const supported = this.dispatcher.supportedPlatforms();

    const rows = await db
      .select({
        id: socialMediaChannels.id,
        platform: socialMediaChannels.platform,
        platformAccountId: socialMediaChannels.platformAccountId,
      })
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.workspaceId, workspaceId),
          eq(socialMediaChannels.isActive, true),
          eq(socialMediaChannels.connectionStatus, 'connected'),
        ),
      );

    const eligible = rows.filter((r) =>
      supported.includes(r.platform as SupportedPlatform),
    );

    // 1) Activate webhooks for FB Pages + IG Business accounts.
    //    Idempotent — Meta accepts repeated subscribe calls without error.
    //    Best-effort: webhook failure shouldn't block polling.
    let webhookActivated = 0;
    const webhookErrors: { channelId: number; reason: string }[] = [];

    for (const row of eligible) {
      if (row.platform !== 'facebook' && row.platform !== 'instagram') continue;
      try {
        const token = await this.channelService.getAccessToken(
          row.id,
          workspaceId,
        );
        if (row.platform === 'facebook') {
          // Phase 2.1: subscribe to messaging fields too so DMs arrive via webhook.
          await this.facebookService.subscribePageToWebhooks(
            row.platformAccountId,
            token,
            [
              'feed',
              'leadgen',
              'messages',
              'messaging_postbacks',
              'message_deliveries',
              'message_reads',
              'message_reactions',
              'message_echoes',
              'message_edits',
            ],
          );
        } else {
          await this.instagramService.subscribeAccountToWebhooks(
            row.platformAccountId,
            token,
            [
              'comments',
              'messages',
              'messaging_postbacks',
              'message_reactions',
            ],
          );
        }
        webhookActivated += 1;
      } catch (err) {
        webhookErrors.push({
          channelId: row.id,
          reason: (err as Error).message,
        });
        this.logger.error(
          `Inbox sync: webhook subscribe failed for channel ${row.id} (${row.platform}): ${(err as Error).message}`,
        );
      }
    }

    // 2) Reset poll cursor for ALL eligible channels so the manual sync
    //    re-fetches historical comments end-to-end. The 5-min cron uses the
    //    incremental cursor for efficiency; manual sync = full refresh, which
    //    is the only consistent way to recover from any platform-side weirdness
    //    (stale ingest cursor, schema drift, post id remapping, etc).
    if (eligible.length > 0) {
      await db
        .update(socialMediaChannels)
        .set({ lastInboxPollAt: null, updatedAt: new Date() })
        .where(
          inArray(
            socialMediaChannels.id,
            eligible.map((r) => r.id),
          ),
        );
    }

    // 3) Enqueue polling for backfill on all supported channels.
    for (let i = 0; i < eligible.length; i++) {
      await this.pollQueue.add(
        'poll',
        { channelId: eligible[i].id },
        // Stagger so we don't hit all platforms at once. jobId makes the
        // request idempotent — calling syncNow twice in quick succession
        // collapses into a single backfill per channel for this window.
        {
          delay: i * 250,
          jobId: `inbox-sync-${eligible[i].id}-${Math.floor(Date.now() / 60_000)}`,
          // One active poll per channel (shared with the cron). A sync that
          // arrives while that channel's poll is running is dropped, and the
          // running poll may overwrite the last_inbox_poll_at reset this sync
          // just made; the next scheduled poll then continues from whatever
          // cursor is stored. That race predates this change (it existed
          // before dedup was added) and is not made worse by it.
          deduplication: { id: pollDedupId(eligible[i].id) },
        },
      );
    }

    return {
      queued: eligible.length,
      channels: eligible.map((r) => r.id),
      webhookActivated,
      webhookErrors,
    };
  }

  // ==========================================================================
  // Lookup helpers used by webhook handlers
  // ==========================================================================

  /**
   * Every channel row that holds this (platform, platformAccountId), across ALL
   * workspaces, ordered by channel id.
   *
   * The same external account (e.g. one Facebook Page) can legitimately be
   * connected to more than one workspace — an agency and its client are both
   * admins of the same Page. Platform webhooks fire only ONCE per event, so any
   * inbound-event handler MUST fan the event out to every matching channel here;
   * resolving to a single row silently drops the event for every other workspace.
   */
  async findChannelsByPlatformAccount(
    platform: SupportedPlatform,
    platformAccountId: string,
  ) {
    // A disconnected channel (history) ingests nothing new from webhooks.
    return db.query.socialMediaChannels.findMany({
      where: and(
        eq(socialMediaChannels.platform, platform),
        eq(socialMediaChannels.platformAccountId, platformAccountId),
        liveChannel(),
      ),
      orderBy: (c, { asc }) => asc(c.id),
    });
  }

  /**
   * @deprecated Resolves to a single channel and therefore drops the event for
   * every other workspace when the same account is connected more than once.
   * Prefer {@link findChannelsByPlatformAccount} and fan out. Kept only for
   * callers that are provably 1:1.
   */
  async findChannelByPlatformAccount(
    platform: SupportedPlatform,
    platformAccountId: string,
  ) {
    const matches = await this.findChannelsByPlatformAccount(
      platform,
      platformAccountId,
    );
    return matches[0];
  }

  /**
   * Resolve Instagram channels by the IG professional account ID that webhooks
   * carry as `entry.id` (stored as `metadata.igWebhookId` at connect time).
   *
   * This exists because Instagram Login's `/me` returns two IDs: the
   * app-scoped `id` (what we persist as `platformAccountId` and what Graph
   * read/publish calls use) and `user_id` (the value webhooks send). A DM or
   * comment webhook therefore never matches on `platformAccountId`, so the
   * webhook handler falls back to this lookup. Like
   * {@link findChannelsByPlatformAccount} it returns every match so a shared
   * account fans out to all its workspaces.
   */
  async findInstagramChannelsByWebhookId(webhookId: string) {
    return db.query.socialMediaChannels.findMany({
      where: and(
        eq(socialMediaChannels.platform, 'instagram'),
        sql`${socialMediaChannels.metadata}->>'igWebhookId' = ${webhookId}`,
        liveChannel(),
      ),
      orderBy: (c, { asc }) => asc(c.id),
    });
  }

  async findTelegramChannelByRouteId(
    routeId: string,
  ): Promise<{ id: number; workspaceId: string } | null> {
    const [row] = await db
      .select({
        id: socialMediaChannels.id,
        workspaceId: socialMediaChannels.workspaceId,
      })
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.telegramWebhookRouteId, routeId),
          // Until finalize deletes the webhook, a disconnected bot still
          // posts here: ignored.
          liveChannel(),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  /** Look up the workspace-side post id from a (channelId, platformPostId) pair. */
  async findOurPostId(
    channelId: number,
    platformPostId: string,
  ): Promise<string | null> {
    const [row] = await findOurPostIdRows(db, channelId, platformPostId);
    return row?.id ?? null;
  }

  // ==========================================================================
  // DM — Phase 2.1
  // ==========================================================================
  // Phase 2.1 ships the foundation:
  //   - schema + types + adapter interface + dispatcher wiring
  //   - service methods serve DM rows from `inbox_items` where type='dm'
  //   - send goes through the platform adapter (which today is a stub per
  //     platform — fills in incrementally)
  //   - count + window-state logic ready for the frontend
  //
  // Per-platform real API integration lands in:
  //   Phase 2.1.fb-impl, 2.1.ig-impl, 2.1.bsky-impl, 2.1.mastodon-impl

  /**
   * Resolve the platform identity for our own outbound DM row. The author
   * fields default to the connected channel's identity (so a DM sent via
   * Schedura is attributed to the brand, not a generic "me").
   */
  private async loadMyDmIdentity(channelId: number): Promise<{
    handle: string;
    displayName: string;
    avatarUrl?: string;
    platformId: string;
  }> {
    const ch = await db.query.socialMediaChannels.findFirst({
      where: eq(socialMediaChannels.id, channelId),
    });
    if (!ch) {
      return { handle: 'me', displayName: 'You', platformId: '' };
    }
    return {
      handle: ch.username?.replace(/^@+/, '').trim() || ch.accountName,
      displayName: ch.accountName,
      avatarUrl: ch.profilePictureUrl ?? undefined,
      platformId: ch.platformAccountId,
    };
  }

  /** See `decodeDmThreadKey` in conversations/lib/thread-key.ts. */
  private decodeDmThreadKey(threadKey: string): {
    channelId: number;
    conversationId: string;
  } {
    return decodeDmThreadKey(threadKey);
  }

  /**
   * List DM conversations in this workspace, grouped by (channelId, conversationId).
   * Mirrors `listCommentThreads` shape so the frontend reuses one list pattern.
   */
  async listDmConversations(
    workspaceId: string,
    userId: string,
    options: {
      channelId?: string;
      folder?: InboxFolder;
      status?: InboxItemStatus;
      cursor?: string;
      limit?: number;
      q?: string;
      sort?: InboxSort;
    },
  ): Promise<{
    threads: DmConversationSummaryDto[];
    nextCursor: string | null;
  }> {
    await this.assertWorkspaceAccess(workspaceId, userId);

    const limit = Math.min(options.limit ?? 20, 100);
    const conditions = [
      eq(inboxItems.workspaceId, workspaceId),
      eq(inboxItems.type, 'dm'),
      // Hide archived rows so a "deleted" conversation drops out of the list.
      // A new incoming message inserts an un-archived row → it reappears.
      isNull(inboxItems.archivedAt),
    ];

    if (isSearchable(options.q)) {
      conditions.push(this.searchCondition(options.q as string));
    }

    if (options.channelId && options.channelId !== 'all') {
      const channelIdNum = Number(options.channelId);
      if (Number.isFinite(channelIdNum)) {
        conditions.push(eq(inboxItems.channelId, channelIdNum));
      }
    }

    const statusFilter = options.status ?? this.folderToStatus(options.folder);
    if (statusFilter) {
      conditions.push(eq(inboxItems.status, statusFilter));
    }

    if (options.cursor) {
      const cursorDate = new Date(options.cursor);
      if (!Number.isNaN(cursorDate.getTime())) {
        conditions.push(lt(inboxItems.platformCreatedAt, cursorDate));
      }
    }

    const rows = await db
      .select()
      .from(inboxItems)
      .where(and(...conditions))
      .orderBy(desc(inboxItems.platformCreatedAt))
      .limit(limit * 10);

    // Group by (channelId, conversationId)
    const groups = new Map<string, InboxItem[]>();
    for (const row of rows) {
      if (!row.conversationId) continue;
      const key = `${row.channelId}:${row.conversationId}`;
      const list = groups.get(key) ?? [];
      list.push(row);
      groups.set(key, list);
    }

    const summariesRaw: {
      summary: DmConversationSummaryDto;
      latestAt: Date;
    }[] = [];

    for (const [key, items] of groups) {
      items.sort(
        (a, b) => b.platformCreatedAt.getTime() - a.platformCreatedAt.getTime(),
      );
      const latest = items[0];
      const unread = items.filter(
        (i) => i.status === 'unread' && !i.fromMe,
      ).length;

      // Participant = freshest non-fromMe author seen in the convo.
      const incoming = items.find((i) => !i.fromMe) ?? latest;
      const lastIncomingAt =
        items
          .filter((i) => !i.fromMe && !isImportedMetadata(i.metadata))
          .map((i) => i.platformCreatedAt)
          .sort((a, b) => b.getTime() - a.getTime())[0] ?? null;

      // Reply-window state (only meaningful for FB/IG; safe no-op for others).
      let replyWindow: DmConversationSummaryDto['replyWindow'];
      if (this.dispatcher.supportsDm(latest.platform)) {
        try {
          const adapter = this.dispatcher.getDm(latest.platform);
          const channel = await this.resolveChannel(
            latest.channelId,
            workspaceId,
          );
          const ws = await adapter.getReplyWindowState(
            channel,
            latest.conversationId!,
            lastIncomingAt,
          );
          replyWindow = {
            canReply: ws.canReply,
            reason: ws.reason,
            windowExpiresAt: ws.windowExpiresAt?.toISOString(),
          };
        } catch (err) {
          this.logger.warn(
            `Reply window state failed for ${latest.platform} convo ${key}: ${(err as Error).message}`,
          );
        }
      }

      summariesRaw.push({
        summary: {
          id: key,
          type: 'dm',
          channelId: String(latest.channelId),
          platform: latest.platform,
          conversationId: latest.conversationId!,
          participant: {
            platformId: incoming.authorPlatformId ?? 'unknown',
            handle: incoming.authorHandle?.trim() || 'unknown',
            displayName:
              incoming.authorDisplayName?.trim() ||
              incoming.authorHandle?.trim() ||
              'Unknown',
            avatarUrl: incoming.authorAvatarUrl ?? undefined,
          },
          lastMessageText: this.deriveLastMessagePreview(latest).text,
          lastMessageKind: this.deriveLastMessagePreview(latest).kind,
          lastMessageAt: latest.platformCreatedAt.toISOString(),
          lastMessageFromMe: latest.fromMe,
          status: this.deriveThreadStatus(items),
          unreadCount: unread,
          totalMessageCount: items.length,
          replyWindow,
        },
        latestAt: latest.platformCreatedAt,
      });
    }

    this.sortThreadSummaries(summariesRaw, options.sort);
    const sliced = summariesRaw.slice(0, limit);
    const nextCursor =
      summariesRaw.length > limit
        ? summariesRaw[limit - 1].latestAt.toISOString()
        : null;

    return { threads: sliced.map((s) => s.summary), nextCursor };
  }

  async getDmThread(
    workspaceId: string,
    userId: string,
    threadKey: string,
  ): Promise<DmThreadDetail> {
    await this.assertWorkspaceAccess(workspaceId, userId);
    const { channelId, conversationId } = this.decodeDmThreadKey(threadKey);

    const items = await db
      .select()
      .from(inboxItems)
      .where(
        and(
          eq(inboxItems.workspaceId, workspaceId),
          eq(inboxItems.channelId, channelId),
          eq(inboxItems.conversationId, conversationId),
          eq(inboxItems.type, 'dm'),
        ),
      )
      .orderBy(asc(inboxItems.platformCreatedAt));

    if (items.length === 0) {
      // Empty conversation isn't necessarily a 404 — caller may be opening a
      // DM the platform hasn't pushed yet. Return shell with no messages.
      const channel = await db.query.socialMediaChannels.findFirst({
        where: eq(socialMediaChannels.id, channelId),
      });
      if (!channel || channel.workspaceId !== workspaceId) {
        throw new NotFoundException('Channel not found in workspace');
      }
      return {
        id: threadKey,
        type: 'dm',
        channelId: String(channelId),
        platform: channel.platform as SupportedPlatform,
        conversationId,
        participant: {
          platformId: 'unknown',
          handle: 'unknown',
          displayName: 'Unknown',
        },
        lastMessageText: '',
        lastMessageKind: 'text',
        lastMessageAt: new Date().toISOString(),
        lastMessageFromMe: false,
        status: 'unread',
        unreadCount: 0,
        totalMessageCount: 0,
        messages: [],
      };
    }

    const latest = items[items.length - 1];
    const incoming = items.find((i) => !i.fromMe) ?? latest;
    const unread = items.filter(
      (i) => i.status === 'unread' && !i.fromMe,
    ).length;
    const lastIncomingAt =
      items
        .filter((i) => !i.fromMe && !isImportedMetadata(i.metadata))
        .map((i) => i.platformCreatedAt)
        .sort((a, b) => b.getTime() - a.getTime())[0] ?? null;

    // One query for every teammate who sent a message in this conversation.
    const dmAuthors = await this.loadAuthorNames(items);

    let replyWindow: DmConversationSummaryDto['replyWindow'];
    if (this.dispatcher.supportsDm(latest.platform)) {
      try {
        const adapter = this.dispatcher.getDm(latest.platform);
        const channel = await this.resolveChannel(channelId, workspaceId);
        const ws = await adapter.getReplyWindowState(
          channel,
          conversationId,
          lastIncomingAt,
        );
        replyWindow = {
          canReply: ws.canReply,
          reason: ws.reason,
          windowExpiresAt: ws.windowExpiresAt?.toISOString(),
        };
      } catch (err) {
        this.logger.warn(
          `Reply window state failed: ${(err as Error).message}`,
        );
      }
    }

    return {
      id: threadKey,
      type: 'dm',
      channelId: String(channelId),
      platform: latest.platform,
      conversationId,
      participant: {
        platformId: incoming.authorPlatformId ?? 'unknown',
        handle: incoming.authorHandle?.trim() || 'unknown',
        displayName:
          incoming.authorDisplayName?.trim() ||
          incoming.authorHandle?.trim() ||
          'Unknown',
        avatarUrl: incoming.authorAvatarUrl ?? undefined,
      },
      lastMessageText: this.deriveLastMessagePreview(latest).text,
      lastMessageKind: this.deriveLastMessagePreview(latest).kind,
      lastMessageAt: latest.platformCreatedAt.toISOString(),
      lastMessageFromMe: latest.fromMe,
      status: this.deriveThreadStatus(items),
      unreadCount: unread,
      totalMessageCount: items.length,
      replyWindow,
      messages: items.map((it) =>
        this.dmItemToDto(it, this.resolveAuthor(it, dmAuthors)),
      ),
    };
  }

  /**
   * Compose the structured "last message" preview for a DM list row.
   * Returns `{ kind, text }` so the frontend can render a Lucide icon
   * matching the attachment type alongside the plain label — cleaner than
   * emoji-prefixed strings. Phase 2.3.
   *
   *   - text DM      → { kind: 'text',  text: <the text> }
   *   - image        → { kind: 'image', text: 'Photo' }
   *   - voice/audio  → { kind: 'voice', text: 'Voice note' }
   *   - video        → { kind: 'video', text: 'Video' }
   *   - file         → { kind: 'file',  text: 'File' }
   *   - empty + none → { kind: 'text',  text: '' }
   */
  private deriveLastMessagePreview(item: InboxItem): {
    kind: 'text' | 'image' | 'voice' | 'video' | 'file';
    text: string;
  } {
    if (item.text && item.text.trim()) return { kind: 'text', text: item.text };
    const md = (item.metadata ?? {}) as Record<string, unknown>;
    const atts = Array.isArray(md.attachments)
      ? (md.attachments as Array<{ kind?: string }>)
      : [];
    if (atts.length === 0) return { kind: 'text', text: '' };
    const first = atts[0];
    switch (first?.kind) {
      case 'voice':
      case 'audio':
        return { kind: 'voice', text: 'Voice note' };
      case 'image':
        return { kind: 'image', text: 'Photo' };
      case 'video':
        return { kind: 'video', text: 'Video' };
      case 'file':
        return { kind: 'file', text: 'File' };
      default:
        return { kind: 'text', text: '' };
    }
  }

  private dmItemToDto(
    item: InboxItem,
    repliedBy?: { id: string; name: string },
  ): DmMessageDto {
    const md = item.metadata ?? {};
    const rawAttachments = Array.isArray(md.attachments) ? md.attachments : [];
    return {
      repliedBy,
      id: item.id,
      author: {
        handle: item.authorHandle?.trim() || 'unknown',
        displayName:
          item.authorDisplayName?.trim() ||
          item.authorHandle?.trim() ||
          'Unknown',
        avatarUrl: item.authorAvatarUrl ?? undefined,
      },
      text: item.text ?? '',
      timestamp: item.platformCreatedAt.toISOString(),
      fromMe: item.fromMe,
      platformItemId: item.platformItemId,
      status: item.status,
      attachments: rawAttachments.length > 0 ? rawAttachments : undefined,
    };
  }

  /**
   * The platform id of the message a DM send answers. 400 when it is not a
   * message of this conversation the platform knows (another conversation, a
   * comment, a send with no platform id yet, a deleted one). With
   * `ifPresent`, a deleted or vanished parent gives null instead: the send goes
   * out without the reply, and that is logged.
   */
  private async resolveDmReplyTarget(
    workspaceId: string,
    channelId: number,
    conversationId: string,
    replyToItemId: string,
    ifPresent: boolean,
  ): Promise<string | null> {
    const parent = await db.query.inboxItems.findFirst({
      where: and(
        eq(inboxItems.id, replyToItemId),
        eq(inboxItems.workspaceId, workspaceId),
      ),
    });
    const check = checkDmReplyTarget(parent, { channelId, conversationId });
    if (check.ok) return check.platformItemId;
    if (check.reason === 'gone' && ifPresent) {
      this.logger.warn(
        `DM reply target ${replyToItemId} in ${channelId}:${conversationId} is gone; sending without the reply`,
      );
      return null;
    }
    throw new BadRequestException(CANNOT_REPLY_TO_MESSAGE);
  }

  /**
   * The contact card or location a DM send carries, or null. 400 when it
   * comes with another card, with files or with text: a card goes alone.
   */
  private dmCardOfSend(
    text: string,
    attachments: ReadonlyArray<unknown> | undefined,
    opts: SendOptions,
  ): DmCard | null {
    const card: DmCard | null = opts.contact
      ? { contact: opts.contact }
      : opts.location
        ? { location: opts.location }
        : null;
    if (!card) return null;
    if (opts.contact && opts.location) throw new BadRequestException(ONE_CARD);
    if (attachments && attachments.length > 0) {
      throw new BadRequestException(CARD_WITHOUT_FILES);
    }
    if (text.trim()) throw new BadRequestException(CARD_WITHOUT_TEXT);
    return card;
  }

  /**
   * Send a DM in an existing conversation. Looks up the channel + platform,
   * checks the reply window (FB/IG), dispatches to the platform adapter, and
   * persists our outbound row.
   */
  async sendDm(
    workspaceId: string,
    userId: string,
    threadKey: string,
    text: string,
    attachments?: import('./adapters/inbox-adapter.interface').DmAttachmentInput[],
    opts: SendOptions = {},
  ): Promise<DmMessageDto> {
    await this.assertWorkspaceAccess(workspaceId, userId);
    const { channelId, conversationId } = this.decodeDmThreadKey(threadKey);

    const channelRow = await db.query.socialMediaChannels.findFirst({
      where: eq(socialMediaChannels.id, channelId),
    });
    if (!channelRow || channelRow.workspaceId !== workspaceId) {
      throw new NotFoundException('Channel not found in workspace');
    }

    const platform = channelRow.platform as SupportedPlatform;
    if (!this.dispatcher.supportsDm(platform)) {
      throw new BadRequestException(
        `Platform '${platform}' doesn't support DMs`,
      );
    }
    // Refused before anything else: Slack and Bluesky have no reply to one message.
    if (opts.replyToItemId) assertDmRepliesSupported(platform);

    const adapter = this.dispatcher.getDm(platform);

    // A card, the files' limits: refused before anything is sent, so a
    // send never goes out in part.
    const card = this.dmCardOfSend(text, attachments, opts);
    if (card && !adapter.sendDmCard) throw cardNotSupported(platform, card);
    for (const a of attachments ?? []) {
      const refusal = dmFileRefusal(platform, a, {
        uploadedAs: this.r2 ? inboxR2KindOf(this.r2, a.url, workspaceId) : null,
      });
      if (refusal) throw new BadRequestException(refusal);
    }

    const channel = await this.sendStep(() =>
      this.resolveChannel(channelId, workspaceId, true),
    );

    // 24h window check — server is source of truth.
    const lastIncomingAtRow = await db
      .select({ at: inboxItems.platformCreatedAt })
      .from(inboxItems)
      .where(
        and(
          eq(inboxItems.workspaceId, workspaceId),
          eq(inboxItems.channelId, channelId),
          eq(inboxItems.conversationId, conversationId),
          eq(inboxItems.fromMe, false),
          notImported(),
        ),
      )
      .orderBy(desc(inboxItems.platformCreatedAt))
      .limit(1);
    const lastIncomingAt = lastIncomingAtRow[0]?.at ?? null;

    const windowState = await this.sendStep(() =>
      adapter.getReplyWindowState(channel, conversationId, lastIncomingAt),
    );
    if (!windowState.canReply) {
      throw new ReplyWindowClosedError(
        windowState.reason ?? 'Cannot reply to this conversation right now',
      );
    }

    // Dispatch with attachments when adapter supports them, otherwise fall
    // back to text-only path. Attachments empty array also falls through.
    const hasAttachments = attachments && attachments.length > 0;
    if (hasAttachments && !adapter.sendDmWithAttachments) {
      throw new BadRequestException(
        `Platform '${platform}' does not support DM attachments yet.`,
      );
    }

    // One send at a time per conversation (see reply()).
    // Keyed by the decoded ids: '07:c' and '7:c' are the same conversation.
    const { created, newRow, myIdentity } = await this.sendLock.withSendLock(
      `${channelId}:${conversationId}`,
      userId,
      async () => {
        if (opts.typingStartedAt && !opts.force) {
          await this.assertNoDmCollision(
            workspaceId,
            channelId,
            conversationId,
            userId,
            opts.typingStartedAt,
          );
        }

        // Read inside the lock, right before the send, so the parent is
        // checked as it stands when the message goes out.
        const replyToPlatformId = opts.replyToItemId
          ? await this.resolveDmReplyTarget(
              workspaceId,
              channelId,
              conversationId,
              opts.replyToItemId,
              opts.replyIfPresent === true,
            )
          : null;
        // Passed only when there is a reply, so every other send calls the
        // adapter exactly as before.
        const sendOpts = replyToPlatformId ? [{ replyToPlatformId }] : [];

        const created = await this.sendStep(() =>
          card
            ? adapter.sendDmCard!(channel, conversationId, card, ...sendOpts)
            : hasAttachments
              ? adapter.sendDmWithAttachments!(
                  channel,
                  conversationId,
                  text,
                  attachments,
                  ...sendOpts,
                )
              : adapter.sendDm(channel, conversationId, text, ...sendOpts),
        );
        // From here on the DM is delivered (I1): no step below may fail the
        // call.
        const myIdentity =
          (await this.afterDelivery('DM identity read', () =>
            this.loadMyDmIdentity(channelId),
          )) ?? dmIdentityOfChannel(channel);

        // `replyChosen` tells a chain platform (Mastodon, where every status
        // answers the last) that this parent was picked, so the timeline
        // quotes it. `platformAliases` are the other platform ids of a send
        // that went out as several messages, so a reply to any finds this
        // row. upsertDm merges metadata, so a later echo keeps both.
        const aliases = created.platformAliasIds ?? [];
        const sentMeta: Record<string, unknown> = {
          ...(replyToPlatformId ? { replyChosen: true } : {}),
          ...(aliases.length > 0 ? { platformAliases: aliases } : {}),
          ...(card ? dmCardMetadata(card) : {}),
        };
        const newRow = await this.afterDelivery('DM row write', () =>
          this.upsertDm({
            workspaceId,
            channelId,
            platform,
            conversationId: created.conversationId,
            platformItemId: created.platformItemId,
            ...(replyToPlatformId
              ? { platformParentId: replyToPlatformId }
              : {}),
            ...(Object.keys(sentMeta).length > 0 ? { metadata: sentMeta } : {}),
            authorPlatformId: myIdentity.platformId,
            authorHandle: myIdentity.handle,
            authorDisplayName: myIdentity.displayName,
            authorAvatarUrl: myIdentity.avatarUrl,
            text: created.text,
            fromMe: true,
            platformCreatedAt: created.platformCreatedAt,
            authoredByUserId: userId,
            attachments: hasAttachments
              ? attachments.map((a) => ({
                  kind: a.kind,
                  url: a.url,
                  contentType: a.contentType,
                  name: a.name ?? null,
                  size: a.size ?? null,
                }))
              : undefined,
          }),
        );
        return { created, newRow, myIdentity };
      },
    );

    // Auto-mark prior inbound unread messages in this conversation as replied
    // — the user just answered, so those incoming messages no longer count as
    // demanding attention. Without this, the conversation list would keep its
    // unread badge after the user already responded.
    // The conversation's reply facts (R1) need `replied_at` on EVERY inbound
    // row not yet answered, whatever its status; only `unread` ones flip to
    // `replied` for the old UI.
    const answeredAt = new Date();
    try {
      await db
        .update(inboxItems)
        .set({
          repliedByUserId: userId,
          repliedAt: answeredAt,
          updatedAt: answeredAt,
        })
        .where(
          and(
            eq(inboxItems.workspaceId, workspaceId),
            eq(inboxItems.channelId, channelId),
            eq(inboxItems.conversationId, conversationId),
            eq(inboxItems.fromMe, false),
            isNull(inboxItems.repliedAt),
          ),
        );
    } catch (err) {
      this.logger.error(
        `replied_at stamp failed after a delivered DM in ${threadKey}: ${errMsg(err)}`,
      );
    }
    // The send has been delivered: a failure of this legacy-UI flip must not
    // turn it into an error response.
    let acknowledged: Array<{ id: string }> = [];
    try {
      acknowledged = await db
        .update(inboxItems)
        .set({ status: 'replied', updatedAt: answeredAt })
        .where(
          and(
            eq(inboxItems.workspaceId, workspaceId),
            eq(inboxItems.channelId, channelId),
            eq(inboxItems.conversationId, conversationId),
            eq(inboxItems.status, 'unread'),
            eq(inboxItems.fromMe, false),
          ),
        )
        .returning({ id: inboxItems.id });
    } catch (err) {
      this.logger.error(
        `legacy unread flip failed after a delivered DM in ${threadKey}: ${errMsg(err)}`,
      );
    }

    for (const ack of acknowledged) {
      this.emitter.emit(workspaceId, 'inbox.item.updated', {
        id: ack.id,
        workspaceId,
        channelId,
        changes: {
          status: 'replied',
          repliedByUserId: userId,
          repliedAt: new Date().toISOString(),
        },
      });
    }

    void this.emitCounts(workspaceId);

    return this.finishDmSend(workspaceId, userId, {
      channelId,
      conversationId,
      created,
      newRow,
      myIdentity,
    });
  }

  /**
   * The shared tail of a delivered DM send (I1: never fails the call). With
   * our row: stamp the author, sync, answer the legacy DTO. Without it: queue
   * a resync carrying the outbound intent and answer from what the platform
   * returned, with UNRECORDED_SEND_ID as the id.
   */
  private async finishDmSend(
    workspaceId: string,
    userId: string,
    sent: {
      channelId: number;
      conversationId: string;
      created: DeliveredSend;
      newRow: InboxItem | null;
      myIdentity: DeliveredIdentity;
    },
  ): Promise<DmMessageDto> {
    const { channelId, created } = sent;
    // The canonical key ('07:c' and '7:c' are the same conversation).
    const threadKey = `${channelId}:${sent.conversationId}`;
    const intent: SyncIntent = {
      kind: 'outbound',
      userId,
      at: created.platformCreatedAt,
    };
    const row =
      sent.newRow ?? (await this.findOwnRow(channelId, created.platformItemId));
    const repliedBy = await this.selfAuthorAfterDelivery(userId);
    if (!row) {
      await this.resyncUnrecorded(workspaceId, threadKey, intent);
      return {
        repliedBy,
        id: UNRECORDED_SEND_ID,
        author: authorOf(sent.myIdentity),
        text: created.text,
        timestamp: created.platformCreatedAt.toISOString(),
        fromMe: true,
        platformItemId: created.platformItemId,
        status: 'replied',
      };
    }
    await this.stampAuthor(row.id, userId);
    await this.syncAfterAction(workspaceId, row.threadKey ?? threadKey, intent);
    return this.dmItemToDto(row, repliedBy);
  }

  /**
   * Send a pre-approved WhatsApp template. This is the only way to reopen a
   * conversation once the 24-hour reply window has closed, so unlike `sendDm`
   * it does NOT check `getReplyWindowState` — that's exactly the state this
   * exists to escape. Only WhatsApp implements template sends today.
   *
   * The template is named either by `templateId` (new clients, with `values`)
   * or by `{ name, language }` (the legacy body: no values, so only a template
   * without variables can go out). The row is found by the channel's WABA, never
   * by the channel itself: a thread on a second number of the same WABA must
   * find the row stored on the first.
   */
  async sendDmTemplate(
    workspaceId: string,
    userId: string,
    threadKey: string,
    input: {
      templateId?: string;
      name?: string;
      language?: string;
      values?: TemplateSendValues;
    },
  ): Promise<DmMessageDto> {
    await this.assertWorkspaceAccess(workspaceId, userId);
    const { channelId, conversationId } = this.decodeDmThreadKey(threadKey);

    const channelRow = await db.query.socialMediaChannels.findFirst({
      where: eq(socialMediaChannels.id, channelId),
    });
    if (!channelRow || channelRow.workspaceId !== workspaceId) {
      throw new NotFoundException('Channel not found in workspace');
    }

    const platform = channelRow.platform as SupportedPlatform;
    if (platform !== 'whatsapp') {
      throw new BadRequestException(
        `Platform '${platform}' doesn't support template sends`,
      );
    }

    const adapter = this.dispatcher.getDm(platform);
    if (!adapter.sendTemplateDm) {
      throw new BadRequestException(
        `Platform '${platform}' doesn't support template sends`,
      );
    }

    // Guard against sending a template Meta would refuse: failing early here
    // beats a raw Graph API error. Templates are stored once per WABA, not per
    // number, so the lookup keys on the channel's WABA.
    const wabaId =
      typeof channelRow.metadata?.wabaId === 'string'
        ? channelRow.metadata.wabaId
        : null;
    let found: WhatsAppMessageTemplate | undefined;
    if (wabaId) {
      if (input.templateId != null) {
        found = await findTemplateById({
          workspaceId,
          wabaId,
          id: String(input.templateId),
        });
      } else if (input.name !== undefined && input.language !== undefined) {
        // A legacy body: `en-US` is stored as `en_US`.
        found = await findMetaTemplateByName({
          workspaceId,
          wabaId,
          name: input.name,
          language: input.language.replace(/-/g, '_'),
        });
      }
    }
    if (!found) throw templateError('TEMPLATE_NOT_FOUND');
    const template: WhatsAppMessageTemplate = found;
    if (template.category === 'AUTHENTICATION') {
      throw validationFailed([
        {
          path: 'templateId',
          rule: 'send.authentication',
          message: 'Login codes are sent by your app, not from Inbox.',
        },
      ]);
    }
    if (template.status !== 'APPROVED') {
      throw templateError('TEMPLATE_NOT_SENDABLE', {
        details: { status: template.status },
      });
    }
    if (sendSupport(template) !== 'ok') {
      throw templateError('TEMPLATE_NOT_SENDABLE', {
        details: { status: template.status, reason: 'UNSUPPORTED_TYPE' },
      });
    }

    // A chat we start (no item of this conversation at all, imported or echoed
    // ones included) needs the person's opt-in on record. Checked before any
    // Meta call and before the send lock, so a refusal sends nothing.
    const isNewThread = !(await this.hasDmItems(
      workspaceId,
      channelId,
      conversationId,
    ));
    if (
      isNewThread &&
      !(await findConsent(db, channelId, lastSegmentOf(conversationId)))
    ) {
      throw templateError('CONSENT_REQUIRED');
    }

    // A legacy body carries no values: a template without variables compiles
    // to no components, one with variables is refused here, naming them.
    const given: TemplateSendValues = input.values ?? { variables: [] };
    // A picture WhatsApp would refuse (a WebP saved as .jpg: Meta 131053)
    // goes as its JPEG copy. Read before the send lock: it may download.
    const values = this.templateImages
      ? await this.templateImages.sendableValues(given)
      : given;
    const compiled = compileSendComponents(template, values);
    if (compiled.issues.length > 0) throw validationFailed(compiled.issues);
    const rendered = renderTemplateMessage(template, values);

    const channel = await this.sendStep(() =>
      this.resolveChannel(channelId, workspaceId, true),
    );
    // One send at a time per conversation, the same lock `sendDm` takes: a
    // double click on "Send right away" must not send two billed messages.
    const { created, newRow, myIdentity } = await this.sendLock.withSendLock(
      `${channelId}:${conversationId}`,
      userId,
      async () => {
        // A double submit, or a teammate, may have started this chat while we
        // waited for the lock: a second first template is a second billed
        // message. Refuse before any Meta call.
        if (
          isNewThread &&
          (await this.hasDmItems(workspaceId, channelId, conversationId))
        ) {
          throw templateError('CHAT_ALREADY_STARTED');
        }
        const created = await this.sendStep(async () => {
          try {
            // The stored row's language: Meta matches `en_US`, never `en-US`.
            return await adapter.sendTemplateDm!(
              channel,
              conversationId,
              template.name,
              template.language,
              compiled.components,
              rendered.text,
            );
          } catch (err) {
            throw (
              (await this.templateSendFailure(err, {
                workspaceId,
                channelId,
                conversationId,
                template,
              })) ?? err
            );
          }
        });
        // From here on the template is delivered (I1): no step below may fail
        // the call.
        await noteTemplateSent(db, wabaId, lastSegmentOf(conversationId));
        const myIdentity =
          (await this.afterDelivery('DM identity read', () =>
            this.loadMyDmIdentity(channelId),
          )) ?? dmIdentityOfChannel(channel);
        // A new chat names its recipient until they write back. The number
        // is Meta's canonical one, the conversation the message is stored in.
        const recipient = isNewThread
          ? await this.recipientOfNewChat(channelId, created.conversationId)
          : null;

        const newRow = await this.afterDelivery('DM row write', () =>
          this.upsertDm({
            workspaceId,
            channelId,
            platform,
            conversationId: created.conversationId,
            platformItemId: created.platformItemId,
            authorPlatformId: myIdentity.platformId,
            authorHandle: myIdentity.handle,
            authorDisplayName: myIdentity.displayName,
            authorAvatarUrl: myIdentity.avatarUrl,
            text: rendered.text,
            fromMe: true,
            platformCreatedAt: created.platformCreatedAt,
            authoredByUserId: userId,
            metadata: {
              template: rendered.meta,
              delivery: {
                state: 'sent',
                at: created.platformCreatedAt.toISOString(),
                error: null,
              },
              ...(recipient ? { recipient } : {}),
            },
          }),
        );
        return { created, newRow, myIdentity };
      },
    );

    await this.afterDelivery('template last sent', () =>
      db
        .update(whatsappMessageTemplates)
        .set({ lastSentAt: new Date(), lastSentByUserId: userId })
        .where(
          and(
            eq(whatsappMessageTemplates.id, template.id),
            eq(whatsappMessageTemplates.workspaceId, workspaceId),
          ),
        ),
    );

    void this.emitCounts(workspaceId);

    // The conversation Meta delivered to, not the one typed: a number typed
    // without Brazil's ninth digit lands in Meta's canonical wa_id, and that is
    // the thread to sync and answer with.
    return this.finishDmSend(workspaceId, userId, {
      channelId,
      conversationId: created.conversationId,
      created,
      newRow,
      myIdentity,
    });
  }

  /** Whether any item of this DM conversation is stored, imported ones too. */
  private async hasDmItems(
    workspaceId: string,
    channelId: number,
    conversationId: string,
  ): Promise<boolean> {
    const [row] = await db
      .select({ itemId: inboxItems.id })
      .from(inboxItems)
      .where(
        and(
          eq(inboxItems.workspaceId, workspaceId),
          eq(inboxItems.channelId, channelId),
          eq(inboxItems.conversationId, conversationId),
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  /**
   * Who a new WhatsApp chat is with: `+<digits>` and the Business app's
   * contact name, when the number is a live contact. A failed read never
   * fails the delivered send (I1): the chat is named by its number.
   */
  private async recipientOfNewChat(
    channelId: number,
    conversationId: string,
  ): Promise<{ handle: string; name: string | null }> {
    const key = lastSegmentOf(conversationId);
    const handle = /^\d+$/.test(key) ? `+${key}` : key;
    const saved = await this.afterDelivery('recipient name read', async () => {
      const [row] = await db
        .select({ fullName: whatsappContacts.fullName })
        .from(whatsappContacts)
        .where(
          and(
            eq(whatsappContacts.channelId, channelId),
            eq(whatsappContacts.contactKey, key),
            isNull(whatsappContacts.removedAt),
          ),
        )
        .limit(1);
      return row ?? null;
    });
    return { handle, name: saved?.fullName?.trim() || null };
  }

  /**
   * A Meta refusal of a template send, in the words of spec 5.10. Null for
   * everything else, which keeps today's `toSendError` path: code 190 (the
   * token, so the channel is disconnected), a code-less error and non-Meta
   * errors. A dropped connection (`NETWORK`, no code) is answered here, in our
   * words, so it never reads "fetch failed" or "Meta error 0".
   */
  private async templateSendFailure(
    err: unknown,
    ctx: {
      workspaceId: string;
      channelId: number;
      conversationId: string;
      template: WhatsAppMessageTemplate;
    },
  ): Promise<InboxSendError | null> {
    // A dropped connection says so in our words: the runtime's own text
    // ("fetch failed", "getaddrinfo ENOTFOUND ...") must never reach a user.
    if (isMetaGraphError(err) && err.type === 'NETWORK') {
      return new InboxSendError(HttpStatus.BAD_GATEWAY, {
        code: 'PLATFORM_ERROR',
        message: 'Couldn’t reach WhatsApp. Try again.',
        retryable: true,
      });
    }
    if (!isMetaGraphError(err) || err.code === null || err.code === 190) {
      return null;
    }
    const { template } = ctx;
    const [firstName, timeZone] = await Promise.all([
      this.firstNameOfContact(
        ctx.workspaceId,
        ctx.channelId,
        ctx.conversationId,
      ),
      this.zoneOfWorkspace(ctx.workspaceId),
    ]);
    const mapped = sendErrorOf(sendErrorMetaOf(err), {
      firstName,
      templateName: template.name,
      category: template.category,
      recipient: ctx.conversationId.slice(
        ctx.conversationId.lastIndexOf(':') + 1,
      ),
      pausedUntil: template.pausedUntil
        ? formatTemplateDate(template.pausedUntil, timeZone, 'time', new Date())
        : null,
    });
    return new InboxSendError(mapped.httpStatus, {
      code: mapped.code,
      message: mapped.title,
      retryable: mapped.retryable,
      detail: mapped.detail,
      metaCode: mapped.metaCode,
    });
  }

  /** First word of the contact's name (latest inbound message), else their handle. */
  private async firstNameOfContact(
    workspaceId: string,
    channelId: number,
    conversationId: string,
  ): Promise<string> {
    try {
      const [latest] = await db
        .select({
          displayName: inboxItems.authorDisplayName,
          handle: inboxItems.authorHandle,
        })
        .from(inboxItems)
        .where(
          and(
            eq(inboxItems.workspaceId, workspaceId),
            eq(inboxItems.channelId, channelId),
            eq(inboxItems.conversationId, conversationId),
            eq(inboxItems.fromMe, false),
          ),
        )
        .orderBy(desc(inboxItems.platformCreatedAt))
        .limit(1);
      const first = latest?.displayName?.trim().split(/\s+/)[0];
      return first || latest?.handle?.trim() || 'This contact';
    } catch (err) {
      this.logger.error(`contact name read failed: ${errMsg(err)}`);
      return 'This contact';
    }
  }

  private async zoneOfWorkspace(workspaceId: string): Promise<string> {
    try {
      const [row] = await db
        .select({ timezone: workspace.timezone })
        .from(workspace)
        .where(eq(workspace.id, workspaceId))
        .limit(1);
      return row?.timezone ?? 'UTC';
    } catch (err) {
      this.logger.error(`workspace time zone read failed: ${errMsg(err)}`);
      return 'UTC';
    }
  }

  /** Mark all unread inbound DM messages in a conversation as needs_reply. */
  async markDmConversationRead(
    workspaceId: string,
    userId: string,
    threadKey: string,
  ): Promise<{ updatedCount: number }> {
    await this.assertWorkspaceAccess(workspaceId, userId);
    const { channelId, conversationId } = this.decodeDmThreadKey(threadKey);

    const updated = await db
      .update(inboxItems)
      .set({ status: 'needs_reply', updatedAt: new Date() })
      .where(
        and(
          eq(inboxItems.workspaceId, workspaceId),
          eq(inboxItems.channelId, channelId),
          eq(inboxItems.conversationId, conversationId),
          eq(inboxItems.status, 'unread'),
          eq(inboxItems.fromMe, false),
        ),
      )
      .returning({ id: inboxItems.id });

    if (updated.length === 0) return { updatedCount: 0 };

    for (const row of updated) {
      this.emitter.emit(workspaceId, 'inbox.item.updated', {
        id: row.id,
        workspaceId,
        channelId,
        changes: { status: 'needs_reply' },
      });
    }
    void this.emitCounts(workspaceId);
    await this.syncAfterAction(workspaceId, threadKey, { kind: 'refresh' });
    return { updatedCount: updated.length };
  }

  /**
   * Idempotent upsert for a DM row (incoming or outbound).
   * Shares the same unique constraint as comments: (channel_id, platform_item_id).
   */
  async upsertDm(input: {
    workspaceId: string;
    channelId: number;
    platform: SupportedPlatform;
    conversationId: string;
    platformItemId: string;
    platformParentId?: string | null;
    authorPlatformId?: string | null;
    authorHandle?: string | null;
    authorDisplayName?: string | null;
    authorAvatarUrl?: string | null;
    text: string;
    fromMe?: boolean;
    platformCreatedAt: Date;
    metadata?: Record<string, any>;
    /** The teammate who sent this. Only meaningful with `fromMe: true`. */
    authoredByUserId?: string | null;
    /** Phase 2.3 — media attached to this message (image/voice/video/file). */
    attachments?: Array<{
      kind: 'image' | 'voice' | 'video' | 'file' | 'audio';
      url: string;
      contentType?: string;
      thumbnailUrl?: string;
      name?: string | null;
      size?: number | null;
    }>;
  }): Promise<InboxItem | null> {
    const mergedMetadata: Record<string, any> = { ...(input.metadata ?? {}) };
    if (input.attachments && input.attachments.length > 0) {
      mergedMetadata.attachments = input.attachments;
    }

    const values: NewInboxItem = {
      workspaceId: input.workspaceId,
      channelId: input.channelId,
      platform: input.platform,
      type: 'dm',
      platformItemId: input.platformItemId,
      platformParentId: input.platformParentId ?? null,
      platformPostId: null,
      conversationId: input.conversationId,
      ourPostId: null,
      authorPlatformId: input.authorPlatformId ?? null,
      authorHandle: input.authorHandle ?? null,
      authorDisplayName: input.authorDisplayName ?? null,
      authorAvatarUrl: input.authorAvatarUrl ?? null,
      text: input.text,
      status: input.fromMe ? 'replied' : 'unread',
      fromMe: input.fromMe ?? false,
      platformCreatedAt: input.platformCreatedAt,
      metadata: mergedMetadata,
      // See `upsertComment` — only our own rows carry a teammate.
      authoredByUserId: input.fromMe ? (input.authoredByUserId ?? null) : null,
    };

    const before = await this.readExistingIngestKey(
      input.channelId,
      input.platformItemId,
    );
    const inserted = await db
      .insert(inboxItems)
      .values(values)
      .onConflictDoUpdate({
        target: [inboxItems.channelId, inboxItems.platformItemId],
        set: {
          conversationId: sql`COALESCE(${inboxItems.conversationId}, EXCLUDED.conversation_id)`,
          authorPlatformId: sql`COALESCE(${inboxItems.authorPlatformId}, EXCLUDED.author_platform_id)`,
          authorHandle: sql`COALESCE(${inboxItems.authorHandle}, EXCLUDED.author_handle)`,
          authorDisplayName: sql`COALESCE(${inboxItems.authorDisplayName}, EXCLUDED.author_display_name)`,
          // A fresh avatar wins (Meta's URLs expire, a Discord hash changes);
          // null keeps the stored one.
          authorAvatarUrl: sql`COALESCE(EXCLUDED.author_avatar_url, ${inboxItems.authorAvatarUrl})`,
          fromMe: sql`${inboxItems.fromMe} OR EXCLUDED.from_me`,
          authoredByUserId: sql`COALESCE(${inboxItems.authoredByUserId}, EXCLUDED.authored_by_user_id)`,
          // A webhook echo of our own reply may land first, without the
          // parent; the send's upsert then fills it in. An upsert without a
          // parent never clears one.
          platformParentId: sql`COALESCE(EXCLUDED.platform_parent_id, ${inboxItems.platformParentId})`,
          // The stored `delivery` (a WhatsApp receipt) wins over the incoming
          // one: re-upserting a sent message must not reset `read` to `sent`.
          // Only the conditional UPDATE in delivery-status.repository may
          // change it. coalesce: a NULL metadata would swallow the whole merge.
          metadata: sql`coalesce(${inboxItems.metadata}, '{}'::jsonb) || EXCLUDED.metadata || CASE WHEN ${inboxItems.metadata}->'delivery' IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('delivery', ${inboxItems.metadata}->'delivery') END`,
          updatedAt: new Date(),
        },
      })
      .returning(returningWithInserted);

    if (inserted.length === 0) return null;
    const { inserted: isInsert, ...row } = inserted[0];

    await this.syncAfterIngest(row, isInsert, before);

    const wasNewInsert =
      Math.abs(row.createdAt.getTime() - row.updatedAt.getTime()) < 1000;
    if (!wasNewInsert) return null;

    this.emitter.emit(input.workspaceId, 'inbox.item.created', {
      id: row.id,
      workspaceId: row.workspaceId,
      channelId: row.channelId,
      platform: row.platform,
      type: row.type,
      platformItemId: row.platformItemId,
      platformParentId: row.platformParentId,
      platformPostId: row.platformPostId,
      conversationId: row.conversationId,
      authorHandle: row.authorHandle,
      authorDisplayName: row.authorDisplayName,
      authorAvatarUrl: row.authorAvatarUrl,
      text: row.text,
      status: row.status,
      fromMe: row.fromMe,
      platformCreatedAt: row.platformCreatedAt.toISOString(),
    });

    void this.emitCounts(input.workspaceId);
    return row;
  }

  /**
   * Record a Discord CHANNEL message the bot just sent (e.g. via Maestro) into
   * the inbox thread for that channel, so it shows up alongside the ingested
   * messages (which the gateway stores as DM-type rows keyed by the Discord
   * channel id). The actual send happens in the caller (DiscordService); this
   * only persists the `fromMe` row + emits the realtime/count events.
   */
  async recordOutgoingDiscordMessage(input: {
    workspaceId: string;
    /** socialMediaChannels.id of the connected Discord row. */
    channelId: number;
    /** The Discord text-channel id (== inbox conversationId). */
    conversationId: string;
    /** The id Discord returned for the sent message. */
    platformItemId: string;
    text: string;
    platformCreatedAt?: Date;
    /** Who sent it; without it the row reads as a platform-side reply (R5). */
    authoredByUserId?: string | null;
    attachments?: Array<{
      kind: 'image' | 'voice' | 'video' | 'file' | 'audio';
      url: string;
      contentType?: string;
    }>;
  }): Promise<void> {
    const myIdentity = await this.loadMyDmIdentity(input.channelId);
    await this.upsertDm({
      workspaceId: input.workspaceId,
      channelId: input.channelId,
      platform: 'discord',
      conversationId: input.conversationId,
      platformItemId: input.platformItemId,
      authorPlatformId: myIdentity.platformId,
      authorHandle: myIdentity.handle,
      authorDisplayName: myIdentity.displayName,
      authorAvatarUrl: myIdentity.avatarUrl,
      text: input.text,
      fromMe: true,
      platformCreatedAt: input.platformCreatedAt ?? new Date(),
      authoredByUserId: input.authoredByUserId ?? null,
      attachments: input.attachments,
    });
  }

  /**
   * Resolve a workspace's connected channel for a platform + a usable (decrypted)
   * access token. Used by Maestro's platform tools (e.g. Slack) for read/resolve
   * ops that call the platform API directly. Outward SENDS go through `sendDm`,
   * which resolves the token + persists the `fromMe` row itself.
   */
  async resolveWorkspaceChannelToken(
    workspaceId: string,
    platform: SupportedPlatform,
  ): Promise<{
    channelId: number;
    platformAccountId: string;
    accountName: string;
    accessToken: string;
  } | null> {
    const row = await db.query.socialMediaChannels.findFirst({
      where: and(
        eq(socialMediaChannels.workspaceId, workspaceId),
        eq(socialMediaChannels.platform, platform),
        liveChannel(),
      ),
    });
    if (!row) return null;
    if (row.connectionStatus && row.connectionStatus !== 'connected') {
      return null;
    }
    const accessToken = await this.channelService.getAccessToken(
      row.id,
      workspaceId,
    );
    return {
      channelId: row.id,
      platformAccountId: row.platformAccountId,
      accountName: row.accountName,
      accessToken,
    };
  }

  /** Soft-delete a DM identified by its platform message id — used by the
   *  Discord gateway when a message is deleted on the platform side (we don't
   *  have our internal id there). Flips text→'[deleted]', status→'done', and
   *  notifies the UI. No-op when the row is absent (a message we never ingested).
   *  (channelId, platformItemId) is unique, so it pins exactly one row. */
  async softDeleteDmByPlatformItemId(input: {
    workspaceId: string;
    channelId: number;
    platformItemId: string;
  }): Promise<boolean> {
    const [row] = await db
      .select()
      .from(inboxItems)
      .where(
        and(
          eq(inboxItems.channelId, input.channelId),
          eq(inboxItems.platformItemId, input.platformItemId),
        ),
      )
      .limit(1);
    // False tells the Discord ingest the message is not stored (yet).
    if (!row) return false;

    const now = new Date();
    await db
      .update(inboxItems)
      .set({
        status: 'done',
        text: '[deleted]',
        metadata: { ...(row.metadata ?? {}), deletedAt: now.toISOString() },
        updatedAt: now,
      })
      .where(eq(inboxItems.id, row.id));

    if (row.threadKey) {
      await this.resync.syncOrEnqueue(input.workspaceId, [row.threadKey]);
    }

    this.emitter.emit(input.workspaceId, 'inbox.item.updated', {
      id: row.id,
      workspaceId: input.workspaceId,
      channelId: row.channelId,
      changes: { status: 'done' },
    });
    void this.emitCounts(input.workspaceId);
    return true;
  }

  /**
   * Bulk-insert imported history rows (WhatsApp Business app coexistence).
   *
   * Imported rows are OLD: they never notify, never emit a realtime / timeline
   * event, never raise unread (item status `done` inbound, `replied` outbound:
   * inbox_items.status, not the conversation's open | later, which this never
   * writes), and `ON CONFLICT DO NOTHING` means a history row can never
   * overwrite a live row that already holds the same (channel_id,
   * platform_item_id). One resync per call, only for the threads that actually
   * gained a row.
   */
  async importDms(
    workspaceId: string,
    channelId: number,
    rows: ImportedDmRow[],
  ): Promise<{ inserted: number; threadKeys: string[] }> {
    const threadKeys = new Set<string>();
    let inserted = 0;

    for (let i = 0; i < rows.length; i += IMPORT_BATCH_SIZE) {
      const batch = rows.slice(i, i + IMPORT_BATCH_SIZE);
      const values: NewInboxItem[] = batch.map((r): NewInboxItem => {
        const metadata: Record<string, unknown> = {
          ...(r.metadata ?? {}),
          [IMPORTED_METADATA_KEY]: true,
        };
        if (r.attachments && r.attachments.length > 0) {
          metadata.attachments = r.attachments;
        }
        return {
          workspaceId,
          channelId,
          platform: 'whatsapp',
          type: 'dm',
          platformItemId: r.platformItemId,
          platformParentId: r.platformParentId ?? null,
          platformPostId: null,
          conversationId: r.conversationId,
          ourPostId: null,
          authorPlatformId: r.authorPlatformId,
          authorHandle: r.authorHandle,
          authorDisplayName: r.authorDisplayName,
          authorAvatarUrl: null,
          text: r.text,
          status: r.fromMe ? 'replied' : 'done',
          fromMe: r.fromMe,
          platformCreatedAt: r.platformCreatedAt,
          metadata,
          authoredByUserId: null,
        };
      });
      if (values.length === 0) continue;

      const fresh = await db
        .insert(inboxItems)
        .values(values)
        .onConflictDoNothing({
          target: [inboxItems.channelId, inboxItems.platformItemId],
        })
        .returning({ threadKey: inboxItems.threadKey });

      inserted += fresh.length;
      for (const f of fresh) if (f.threadKey) threadKeys.add(f.threadKey);
    }

    const keys = [...threadKeys];
    if (keys.length > 0) {
      await this.resync.syncOrEnqueue(workspaceId, keys);
    }
    return { inserted, threadKeys: keys };
  }

  /**
   * Fill in the media of an imported placeholder row (history media arrives
   * later, as a separate webhook). Only rows imported by `importDms` match, so
   * a live row that shares the id is never touched. No notify: the row is old.
   */
  async attachImportedMedia(i: {
    workspaceId: string;
    channelId: number;
    platformItemId: string;
    attachment: ImportedAttachment | null;
    kind: MediaPlaceholderKind;
    caption?: string;
  }): Promise<boolean> {
    const base = sql`coalesce(${inboxItems.metadata}, '{}'::jsonb)`;
    const set = i.attachment
      ? {
          metadata: sql`(${base} - 'mediaPlaceholder') || ${JSON.stringify({ attachments: [i.attachment] })}::jsonb`,
          text:
            i.caption === undefined
              ? sql`${inboxItems.text}`
              : sql`CASE WHEN coalesce(${inboxItems.text}, '') = '' THEN ${i.caption} ELSE ${inboxItems.text} END`,
          updatedAt: new Date(),
        }
      : {
          metadata: sql`${base} || ${JSON.stringify({ mediaPlaceholder: { kind: i.kind } })}::jsonb`,
          updatedAt: new Date(),
        };

    const [row] = await db
      .update(inboxItems)
      .set(set)
      .where(
        and(
          eq(inboxItems.channelId, i.channelId),
          eq(inboxItems.platformItemId, i.platformItemId),
          sql`(${inboxItems.metadata}->>'imported') = 'true'`,
        ),
      )
      .returning({ id: inboxItems.id, threadKey: inboxItems.threadKey });
    if (!row) return false;

    if (row.threadKey) {
      await this.resync.syncOrEnqueue(i.workspaceId, [row.threadKey]);
    }
    this.emitter.emit(i.workspaceId, 'inbox.item.updated', {
      id: row.id,
      workspaceId: i.workspaceId,
      channelId: i.channelId,
      changes: {},
    });
    return true;
  }

  /**
   * A WhatsApp customer or business edit: replace the text and stamp
   * `metadata.editedAt`. False when the message was never stored, so an edit
   * can never create a row, and a revoked one (`deletedAt`) is never revived.
   */
  async editDmByPlatformItemId(i: {
    workspaceId: string;
    channelId: number;
    platformItemId: string;
    text: string;
    editedAt: Date;
  }): Promise<boolean> {
    const [row] = await db
      .update(inboxItems)
      .set({
        text: i.text,
        metadata: sql`coalesce(${inboxItems.metadata}, '{}'::jsonb) || ${JSON.stringify({ editedAt: i.editedAt.toISOString() })}::jsonb`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(inboxItems.channelId, i.channelId),
          eq(inboxItems.platformItemId, i.platformItemId),
          // A late or retried edit must not bring back a revoked message.
          sql`(${inboxItems.metadata}->>'deletedAt') IS NULL`,
        ),
      )
      .returning({ id: inboxItems.id, threadKey: inboxItems.threadKey });
    if (!row) return false;

    if (row.threadKey) {
      await this.resync.syncOrEnqueue(i.workspaceId, [row.threadKey]);
    }
    this.emitter.emit(i.workspaceId, 'inbox.item.updated', {
      id: row.id,
      workspaceId: i.workspaceId,
      channelId: i.channelId,
      changes: {},
    });
    return true;
  }

  /**
   * Gives the customer's inbound messages in the named DM conversations the
   * name saved for them in the WhatsApp Business app, so a conversation that
   * already exists shows the contact's name and not the profile name or the
   * number. Only inbound rows (`from_me` is false) carry the customer's name,
   * and a row that already holds `name` is left alone. The threads that changed
   * are resynced so the list and the header catch up. Returns the rows changed.
   */
  async renameDmParticipant(i: {
    workspaceId: string;
    channelId: number;
    conversationIds: string[];
    name: string;
  }): Promise<number> {
    if (i.conversationIds.length === 0) return 0;
    const rows = await db
      .update(inboxItems)
      .set({ authorDisplayName: i.name, updatedAt: new Date() })
      .where(
        and(
          eq(inboxItems.workspaceId, i.workspaceId),
          eq(inboxItems.channelId, i.channelId),
          eq(inboxItems.type, 'dm'),
          eq(inboxItems.fromMe, false),
          inArray(inboxItems.conversationId, i.conversationIds),
          sql`${inboxItems.authorDisplayName} IS DISTINCT FROM ${i.name}`,
        ),
      )
      .returning({ threadKey: inboxItems.threadKey });
    if (rows.length === 0) return 0;

    const keys = new Set<string>();
    for (const r of rows) if (r.threadKey) keys.add(r.threadKey);
    if (keys.size > 0) await this.resync.syncOrEnqueue(i.workspaceId, keys);
    return rows.length;
  }
}
