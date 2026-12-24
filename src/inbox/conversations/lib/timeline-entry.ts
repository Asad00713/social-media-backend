import type { InboxItem } from '../../../drizzle/schema/inbox.schema';
import type { InboxNote } from '../../../drizzle/schema/inbox-notes.schema';
import type { ScheduledInboxMessage } from '../../../drizzle/schema/scheduled-inbox-messages.schema';
import { contactCardOf, sharedLocationOf } from '../../lib/dm-cards';
import { canEditDm } from './dm-message-actions';
import type {
  Attachment,
  CampaignRef,
  ContactCard,
  DeliveryInfo,
  MediaPlaceholder,
  SendErrorCode,
  SharedLocation,
  TemplateHeaderMeta,
  TimelineEntry,
  TimelineTemplate,
  UserRef,
} from '../dto/contract';

/** `metadata.campaign` of a message a WhatsApp campaign sent. */
export function campaignOf(
  metadata: InboxItem['metadata'],
): CampaignRef | undefined {
  const raw = metadataKey(metadata, 'campaign');
  return isObj(raw) && isStr(raw.id) && isStr(raw.name)
    ? { id: raw.id, name: raw.name }
    : undefined;
}

type MessageEntry = Extract<TimelineEntry, { kind: 'message' }>;

const KINDS: ReadonlySet<string> = new Set([
  'image',
  'video',
  'audio',
  'voice',
  'file',
]);

function attachmentsOf(metadata: InboxItem['metadata']): Attachment[] {
  const raw = (metadata as Record<string, unknown> | null)?.attachments;
  if (!Array.isArray(raw)) return [];
  const out: Attachment[] = [];
  for (const a of raw) {
    if (!a || typeof a !== 'object') continue;
    const { kind, url, contentType, thumbnailUrl, name, size } = a as Record<
      string,
      unknown
    >;
    if (typeof url !== 'string' || typeof kind !== 'string') continue;
    if (!KINDS.has(kind)) continue;
    out.push({
      kind: kind as Attachment['kind'],
      url,
      contentType: typeof contentType === 'string' ? contentType : null,
      thumbnailUrl: typeof thumbnailUrl === 'string' ? thumbnailUrl : null,
      // Rows from before name and size were kept read as null, never absent.
      name: typeof name === 'string' ? name : null,
      size:
        typeof size === 'number' && Number.isInteger(size) && size >= 0
          ? size
          : null,
    });
  }
  return out;
}

const TEMPLATE_CATEGORIES: ReadonlySet<string> = new Set([
  'MARKETING',
  'UTILITY',
  'AUTHENTICATION',
]);
const DELIVERY_STATES: ReadonlySet<string> = new Set([
  'sent',
  'delivered',
  'read',
  'failed',
]);
const SEND_ERROR_CODES: ReadonlySet<string> = new Set([
  'MARKETING_LIMIT',
  'US_MARKETING',
  'MARKETING_OPTED_OUT',
  'TEMPLATE_PAUSED',
  'TEMPLATE_DISABLED',
  'TEMPLATE_NOT_FOUND',
  'TEMPLATE_VALUES_INVALID',
  'UNDELIVERABLE',
  'MESSAGING_LIMIT',
  'PAYMENT_ISSUE',
  'ACCOUNT_RESTRICTED',
  'RATE_LIMITED',
  'PLATFORM_ERROR',
]);

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const isStr = (v: unknown): v is string => typeof v === 'string';

function metadataKey(metadata: InboxItem['metadata'], key: string): unknown {
  return isObj(metadata) ? metadata[key] : undefined;
}

/** `undefined` = malformed; `null` = no header. */
function headerOf(raw: unknown): TemplateHeaderMeta | null | undefined {
  if (raw === null || raw === undefined) return null;
  if (!isObj(raw)) return undefined;
  switch (raw.kind) {
    case 'text':
      return isStr(raw.text) ? { kind: 'text', text: raw.text } : undefined;
    case 'image':
    case 'video':
    case 'document': {
      if (!isStr(raw.url)) return undefined;
      return isStr(raw.filename)
        ? { kind: raw.kind, url: raw.url, filename: raw.filename }
        : { kind: raw.kind, url: raw.url };
    }
    case 'location':
      return isStr(raw.name) && isStr(raw.address)
        ? { kind: 'location', name: raw.name, address: raw.address }
        : undefined;
    default:
      return undefined;
  }
}

/**
 * `metadata.template` of a sent WhatsApp template, as the timeline shows it
 * (`language` stays behind). Absent when missing or malformed.
 */
export function templateOf(
  metadata: InboxItem['metadata'],
): TimelineTemplate | undefined {
  const raw = metadataKey(metadata, 'template');
  if (!isObj(raw)) return undefined;
  if (!isStr(raw.name) || !isStr(raw.body)) return undefined;
  if (!isStr(raw.category) || !TEMPLATE_CATEGORIES.has(raw.category))
    return undefined;
  const header = headerOf(raw.header);
  if (header === undefined) return undefined;
  if (raw.footer !== null && raw.footer !== undefined && !isStr(raw.footer))
    return undefined;
  if (!Array.isArray(raw.buttons)) return undefined;
  const buttons: { type: string; text: string }[] = [];
  for (const b of raw.buttons) {
    if (!isObj(b) || !isStr(b.type) || !isStr(b.text)) return undefined;
    buttons.push({ type: b.type, text: b.text });
  }
  return {
    templateId: isStr(raw.templateId) ? raw.templateId : null,
    name: raw.name,
    category: raw.category as TimelineTemplate['category'],
    header,
    body: raw.body,
    footer: isStr(raw.footer) ? raw.footer : null,
    buttons,
  };
}

/** `metadata.delivery` of an outbound WhatsApp message. Absent when missing or malformed. */
export function deliveryOf(
  metadata: InboxItem['metadata'],
): DeliveryInfo | undefined {
  const raw = metadataKey(metadata, 'delivery');
  if (!isObj(raw)) return undefined;
  if (!isStr(raw.state) || !DELIVERY_STATES.has(raw.state)) return undefined;
  if (!isStr(raw.at)) return undefined;
  const state = raw.state as DeliveryInfo['state'];
  if (raw.error === null || raw.error === undefined)
    return { state, at: raw.at, error: null };
  const e = raw.error;
  if (
    !isObj(e) ||
    !isStr(e.code) ||
    !SEND_ERROR_CODES.has(e.code) ||
    typeof e.metaCode !== 'number' ||
    !isStr(e.title) ||
    !isStr(e.detail)
  )
    return undefined;
  return {
    state,
    at: raw.at,
    error: {
      code: e.code as SendErrorCode,
      metaCode: e.metaCode,
      title: e.title,
      detail: e.detail,
    },
  };
}

const PLACEHOLDER_KINDS: ReadonlySet<string> = new Set([
  'image',
  'video',
  'audio',
  'file',
]);

/** `metadata.mediaPlaceholder` of an imported row whose media is still missing. */
export function mediaPlaceholderOf(
  metadata: InboxItem['metadata'],
): MediaPlaceholder | undefined {
  const raw = metadataKey(metadata, 'mediaPlaceholder');
  if (!isObj(raw)) return undefined;
  if (raw.kind === null) return { kind: null };
  if (isStr(raw.kind) && PLACEHOLDER_KINDS.has(raw.kind))
    return { kind: raw.kind as NonNullable<MediaPlaceholder['kind']> };
  return undefined;
}

/** `metadata.editedAt` (ISO string) of an edited message. */
export function editedAtOf(
  metadata: InboxItem['metadata'],
): string | undefined {
  const raw = metadataKey(metadata, 'editedAt');
  return isStr(raw) && raw !== '' ? raw : undefined;
}

/**
 * `metadata.contact` of a contact-card message (sent or received). Absent when
 * missing or malformed: no name, or not an object. Unreadable phones / emails
 * are dropped.
 */
export function contactOf(
  metadata: InboxItem['metadata'],
): ContactCard | undefined {
  return contactCardOf(metadataKey(metadata, 'contact')) ?? undefined;
}

/**
 * `metadata.location` of a location message (sent or received). Absent when
 * missing or malformed: a coordinate that is not a finite number in range.
 */
export function locationOf(
  metadata: InboxItem['metadata'],
): SharedLocation | undefined {
  return sharedLocationOf(metadataKey(metadata, 'location')) ?? undefined;
}

type Reaction = NonNullable<MessageEntry['reactions']>[number];

/**
 * `metadata.reactions` (actor key → emoji; ours is `me`) grouped by emoji:
 * ours first, then by count, ties in the order first seen. Values that are
 * not a non-empty string are skipped. Absent when there is none.
 */
export function reactionsOf(
  metadata: InboxItem['metadata'],
): Reaction[] | undefined {
  const raw = metadataKey(metadata, 'reactions');
  if (!isObj(raw)) return undefined;
  const groups = new Map<string, Reaction>();
  for (const [actor, emoji] of Object.entries(raw)) {
    if (!isStr(emoji) || emoji === '') continue;
    const group = groups.get(emoji) ?? { emoji, count: 0, isMine: false };
    group.count += 1;
    if (actor === 'me') group.isMine = true;
    groups.set(emoji, group);
  }
  if (groups.size === 0) return undefined;
  // Array.prototype.sort is stable: equal groups keep their first-seen order.
  return [...groups.values()].sort(
    (a, b) => Number(b.isMine) - Number(a.isMine) || b.count - a.count,
  );
}

/** One dm row as a conversation-timeline message entry (contract shape). */
export function messageEntryOf(
  item: InboxItem,
  sentBy: UserRef | null,
  canDelete: boolean,
): MessageEntry {
  const template = templateOf(item.metadata);
  const campaign = campaignOf(item.metadata);
  const delivery = deliveryOf(item.metadata);
  const mediaPlaceholder = mediaPlaceholderOf(item.metadata);
  const editedAt = editedAtOf(item.metadata);
  const contact = contactOf(item.metadata);
  const location = locationOf(item.metadata);
  const reactions = reactionsOf(item.metadata);
  const entry: MessageEntry = {
    kind: 'message',
    id: item.id,
    from: item.fromMe ? 'me' : 'them',
    author: {
      handle: item.authorHandle ?? '',
      displayName: item.authorDisplayName,
      avatarUrl: item.authorAvatarUrl,
    },
    text: item.text ?? '',
    at: item.platformCreatedAt.toISOString(),
    attachments: attachmentsOf(item.metadata),
    sentBy,
    canDelete,
  };
  // Keys appear only when there is something to show.
  if (template) entry.template = template;
  if (campaign) entry.campaign = campaign;
  if (delivery) entry.delivery = delivery;
  if (mediaPlaceholder) entry.mediaPlaceholder = mediaPlaceholder;
  if (editedAt) entry.editedAt = editedAt;
  if (contact) entry.contact = contact;
  if (location) entry.location = location;
  if (reactions) entry.reactions = reactions;
  if (canEditDm(item)) entry.canEdit = true;
  return entry;
}

const REPLY_QUOTE_MAX = 140;

/**
 * Platforms where a dm's platform_parent_id is a message the user chose to
 * answer (Discord reply, Telegram reply_to_message, Messenger / Instagram
 * reply_to, WhatsApp context.id). Mastodon chains every status to the
 * previous one and a Slack parent is the thread root, so a quote there would
 * only repeat the line above (or the root on every reply). A Mastodon reply
 * we sent to a message we picked is marked `metadata.replyChosen` instead.
 */
export const REPLY_QUOTE_PLATFORMS: ReadonlySet<string> = new Set([
  'discord',
  'telegram',
  'facebook',
  'instagram',
  'whatsapp',
]);

type ReplyAttachment = NonNullable<MessageEntry['replyTo']>['attachment'];

/**
 * The kind the quote names for a parent with media: its first valid
 * attachment, else the kind of an imported message whose media has not
 * arrived. The sync's last_attachment_kind follows the same rule (0115). A
 * deleted message keeps its attachments but names none.
 */
function replyAttachmentOf(item: InboxItem): ReplyAttachment {
  if (isStr(metadataKey(item.metadata, 'deletedAt'))) return null;
  const first = attachmentsOf(item.metadata)[0];
  if (first) return first.kind;
  return mediaPlaceholderOf(item.metadata)?.kind ?? null;
}

/**
 * The picture the quote shows for a parent with media: its first valid
 * attachment's, when that is an image (its thumbnail, else its url: the chip
 * is small and the full image can be several MB) or a video with a
 * thumbnail. A deleted message shows none, as it names no attachment.
 */
function replyThumbnailOf(item: InboxItem): string | null {
  if (isStr(metadataKey(item.metadata, 'deletedAt'))) return null;
  const first = attachmentsOf(item.metadata)[0];
  if (!first) return null;
  if (first.kind === 'image') return first.thumbnailUrl ?? first.url;
  if (first.kind === 'video') return first.thumbnailUrl;
  return null;
}

/**
 * The other platform ids of one logical send (`metadata.platformAliases`):
 * a send that went out as several platform messages (one per photo, or a
 * voice note and then its text) is stored as one row under ONE of them; a
 * reply to any of the others still answers that row. Strings only.
 */
export function platformAliasesOf(metadata: InboxItem['metadata']): string[] {
  const raw = metadataKey(metadata, 'platformAliases');
  if (!Array.isArray(raw)) return [];
  return raw.filter((a): a is string => isStr(a) && a !== '');
}

/**
 * The dm rows by every platform id a reply can name: each row's own
 * platform_item_id, then its aliases. A row stored under the id itself wins
 * over another row's alias, whatever the order.
 */
export function dmByPlatformIdOf(
  items: readonly InboxItem[],
): Map<string, InboxItem> {
  const map = new Map<string, InboxItem>();
  for (const it of items) map.set(it.platformItemId, it);
  for (const it of items) {
    for (const alias of platformAliasesOf(it.metadata)) {
      if (!map.has(alias)) map.set(alias, it);
    }
  }
  return map;
}

/**
 * The quote strip of a message that answers another one (Discord
 * `referenced_message_id`, stored as platform_parent_id). `undefined` when
 * the platform has no chosen replies (REPLY_QUOTE_PLATFORMS) and the item is
 * not a reply we chose (`metadata.replyChosen`), or the item answers nothing
 * or names itself; `null` when the answered message is not in `byPlatformId`.
 */
export function replyToOf(
  item: InboxItem,
  byPlatformId: ReadonlyMap<string, InboxItem>,
  platform: string,
): MessageEntry['replyTo'] {
  if (
    !REPLY_QUOTE_PLATFORMS.has(platform) &&
    metadataKey(item.metadata, 'replyChosen') !== true
  )
    return undefined;
  const parentId = item.platformParentId;
  if (!parentId || parentId === item.platformItemId) return undefined;
  const parent = byPlatformId.get(parentId);
  if (!parent) return null;
  const authorName = parent.fromMe
    ? 'You'
    : parent.authorDisplayName?.trim() ||
      parent.authorHandle?.trim() ||
      'Someone';
  const text = (parent.text ?? '').trim();
  const chars = Array.from(text);
  return {
    authorName,
    text:
      chars.length > REPLY_QUOTE_MAX
        ? `${chars
            .slice(0, REPLY_QUOTE_MAX - 1)
            .join('')
            .trimEnd()}…`
        : text,
    attachment: replyAttachmentOf(parent),
    thumbnailUrl: replyThumbnailOf(parent),
  };
}

/** One internal note as a timeline entry; only its author may delete it. */
export function noteEntryOf(
  note: InboxNote,
  author: UserRef,
  mentions: UserRef[],
  viewerId: string,
): Extract<TimelineEntry, { kind: 'note' }> {
  return {
    kind: 'note',
    id: note.id,
    author,
    body: note.body,
    mentions,
    at: note.createdAt.toISOString(),
    canDelete: note.authorUserId !== null && note.authorUserId === viewerId,
  };
}

/**
 * parent_item_id means two things on a scheduled row: for a comment, the
 * comment it sits under; for a DM, the message it replies to. The wire keeps
 * them apart, so a DM never looks like a comment reply.
 */
export function scheduledTargetsOf(
  s: Pick<ScheduledInboxMessage, 'type' | 'parentItemId'>,
): { parentItemId: string | null; replyToItemId: string | null } {
  return s.type === 'dm'
    ? { parentItemId: null, replyToItemId: s.parentItemId ?? null }
    : { parentItemId: s.parentItemId ?? null, replyToItemId: null };
}

/**
 * A queued reply as a timeline entry. The contract exposes only `pending` and
 * `failed`; the in-flight `sending` state reads as pending.
 */
export function scheduledEntryOf(
  s: ScheduledInboxMessage,
  by: UserRef | null,
): Extract<TimelineEntry, { kind: 'scheduled' }> {
  return {
    kind: 'scheduled',
    id: s.id,
    text: s.text,
    attachments: s.attachments ?? [],
    sendAt: s.scheduledAt.toISOString(),
    by,
    status: s.status === 'failed' ? 'failed' : 'pending',
    error: s.errorMessage,
    ...scheduledTargetsOf(s),
  };
}
