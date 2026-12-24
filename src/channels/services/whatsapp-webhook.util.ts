import type {
  ContactCard,
  SharedLocation,
} from '../../inbox/conversations/dto/contract';
import {
  contactCardOf,
  contactTextOf,
  locationTextOf,
  sharedLocationOf,
} from '../../inbox/lib/dm-cards';

export interface ParsedWhatsAppMedia {
  mediaId: string;
  kind: 'image' | 'video' | 'audio' | 'voice' | 'file';
  mimeType?: string;
  caption?: string;
  filename?: string;
}

export interface ParsedWhatsAppMessage {
  phoneNumberId: string;
  fromWaId: string;
  messageId: string;
  text: string;
  timestamp: Date;
  authorName?: string;
  isText: boolean;
  /** Present for image/video/audio/voice/document/sticker messages. */
  media?: ParsedWhatsAppMedia;
  /** The text of a location / contacts message: the place or contact name. */
  note?: string;
  /** A shared location; absent when its coordinates are unreadable. */
  location?: SharedLocation;
  /** The first shared contact; absent when it has no name. */
  contact?: ContactCard;
  referral?: Record<string, any>;
  /** The wamid this message answers (`context.id`); absent when it answers nothing. */
  parentMessageId?: string;
}

/** A location or contacts message: the text it stores and the card it carries. */
export interface ParsedWhatsAppCard {
  note: string;
  location?: SharedLocation;
  contact?: ContactCard;
}

type Rec = Record<string, unknown>;

const recordOf = (v: unknown): Rec =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Rec) : {};

const filled = (v: unknown): v is string =>
  typeof v === 'string' && v.trim() !== '';

/** The name of a WhatsApp contact: `formatted_name`, else its parts joined. */
function contactNameOf(raw: unknown): string {
  const name = recordOf(raw);
  if (filled(name.formatted_name)) return name.formatted_name;
  return [name.prefix, name.first_name, name.middle_name, name.last_name]
    .filter(filled)
    .map((p) => p.trim())
    .join(' ');
}

/**
 * A WhatsApp `contacts[]` entry as a ContactCard: a phone without `phone`
 * falls back to its `wa_id` (an international number without the '+').
 */
function whatsAppContactOf(raw: unknown): ContactCard | null {
  const c = recordOf(raw);
  const phones = Array.isArray(c.phones)
    ? c.phones.map((item: unknown): string | undefined => {
        const p = recordOf(item);
        if (filled(p.phone)) return p.phone;
        return filled(p.wa_id) ? `+${p.wa_id.trim()}` : undefined;
      })
    : [];
  const emails = Array.isArray(c.emails)
    ? c.emails.map((item: unknown): unknown => recordOf(item).email)
    : [];
  return contactCardOf({ name: contactNameOf(c.name), phones, emails });
}

/**
 * The card of a `location` / `contacts` message (`msg` is the whole message),
 * or undefined for any other type. Shared by inbound messages, echoes and
 * history. Unreadable data keeps the message as 'Location' / 'Contact'
 * without a card; only the first of several shared contacts is kept.
 */
export function cardOf(
  type: string,
  msg: unknown,
): ParsedWhatsAppCard | undefined {
  const m = recordOf(msg);
  if (type === 'location') {
    const location = sharedLocationOf(m.location);
    return location
      ? { note: locationTextOf(location), location }
      : { note: locationTextOf(null) };
  }
  if (type === 'contacts') {
    const first: unknown = Array.isArray(m.contacts)
      ? m.contacts[0]
      : undefined;
    const contact = whatsAppContactOf(first);
    return contact
      ? { note: contactTextOf(contact), contact }
      : { note: contactTextOf(null) };
  }
  return undefined;
}

/**
 * The wamid a message answers: `context.id` of a reply. Only the id counts: a
 * forwarded message carries `context.forwarded` / `frequently_forwarded` and
 * no id, and is not a reply. Shared by inbound messages, echoes and history.
 */
export function contextIdOf(msg: unknown): string | undefined {
  if (typeof msg !== 'object' || msg === null) return undefined;
  const context = (msg as { context?: unknown }).context;
  if (typeof context !== 'object' || context === null) return undefined;
  const id = (context as { id?: unknown }).id;
  return typeof id === 'string' && id.trim() !== '' ? id : undefined;
}

/**
 * The media node of a WhatsApp message (`msg[type]`) as a `ParsedWhatsAppMedia`,
 * or null when `type` is not a media type. Shared by inbound messages, echoes
 * and history so all three map `type` to `kind` identically.
 */
export function mediaOf(type: string, node: any): ParsedWhatsAppMedia | null {
  if (
    type !== 'image' &&
    type !== 'video' &&
    type !== 'audio' &&
    type !== 'document' &&
    type !== 'sticker'
  ) {
    return null;
  }
  const n = node ?? {};
  const kind: ParsedWhatsAppMedia['kind'] =
    type === 'image' || type === 'sticker'
      ? 'image'
      : type === 'video'
        ? 'video'
        : type === 'document'
          ? 'file'
          : n?.voice === true
            ? 'voice'
            : 'audio';
  return {
    mediaId: String(n?.id ?? ''),
    kind,
    mimeType: n?.mime_type ? String(n.mime_type) : undefined,
    caption: typeof n?.caption === 'string' ? n.caption : undefined,
    filename:
      type === 'document' && n?.filename ? String(n.filename) : undefined,
  };
}

/**
 * The words of a button the customer pressed: a template's quick reply
 * (`button`), or a reply button or list row (`interactive`). They are the
 * customer's answer, so the Inbox shows them as a message.
 */
function pressedButtonOf(msg: unknown): string | null {
  const m = recordOf(msg);
  if (m.type === 'button') return textOrNull(recordOf(m.button).text);
  if (m.type !== 'interactive') return null;
  const i = recordOf(m.interactive);
  return textOrNull(recordOf(i.button_reply ?? i.list_reply).title);
}

/** Flatten a WhatsApp Cloud API webhook into inbound message rows. Ignores
 *  status callbacks (delivery/read) and keeps non-text as isText=false. */
export function parseWhatsAppMessages(payload: any): ParsedWhatsAppMessage[] {
  const out: ParsedWhatsAppMessage[] = [];
  if (payload?.object !== 'whatsapp_business_account') return out;
  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      if (change?.field !== 'messages') continue;
      const value = change.value ?? {};
      const phoneNumberId = value?.metadata?.phone_number_id;
      const messages = value?.messages ?? [];
      if (!phoneNumberId || messages.length === 0) continue; // status-only → skip
      const nameByWaId = new Map<string, string>();
      for (const c of value?.contacts ?? []) {
        if (c?.wa_id && c?.profile?.name)
          nameByWaId.set(c.wa_id, c.profile.name);
      }
      for (const msg of messages) {
        const parentMessageId = contextIdOf(msg);
        const base = {
          phoneNumberId: String(phoneNumberId),
          fromWaId: String(msg?.from || msg?.from_user_id || ''),
          messageId: String(msg?.id ?? ''),
          timestamp: msg?.timestamp
            ? new Date(Number(msg.timestamp) * 1000)
            : new Date(),
          authorName: nameByWaId.get(String(msg?.from ?? '')),
          referral: msg?.referral,
          ...(parentMessageId ? { parentMessageId } : {}),
        };
        const type = msg?.type as string | undefined;
        const mediaNode = type ? mediaOf(type, msg?.[type]) : null;
        const card = type ? cardOf(type, msg) : undefined;

        if (type === 'text' && typeof msg?.text?.body === 'string') {
          out.push({ ...base, text: String(msg.text.body), isText: true });
        } else if (mediaNode) {
          out.push({
            ...base,
            text: mediaNode.caption ?? '',
            isText: false,
            media: mediaNode,
          });
        } else if (card) {
          out.push({ ...base, text: '', isText: false, ...card });
        } else {
          const pressed = pressedButtonOf(msg);
          if (pressed) out.push({ ...base, text: pressed, isText: true });
        }
        // else: unsupported (system/...) — skip. A reaction is not a
        // message either: `parseWhatsAppReactions` reads it.
      }
    }
  }
  return out;
}

/** The target and emoji of a `reaction` message, before anyone is attached to it. */
export interface WhatsAppReactionNode {
  /** The wamid reacted to (`reaction.message_id`). */
  targetId: string;
  /**
   * The emoji as Meta sent it: a character or "U+1F44D" text (the inbox
   * normalises it). Null when the reaction was removed: Meta then omits
   * `emoji`.
   */
  emoji: string | null;
}

/**
 * The `reaction` node of a WhatsApp message (`msg` is the whole message), or
 * null when it is not a readable reaction: another type, no target, or an
 * `emoji` that is not text. Shared by inbound messages and echoes.
 * Docs: developers.facebook.com/docs/whatsapp/cloud-api/webhooks/reference/messages/reaction
 */
export function reactionOf(msg: unknown): WhatsAppReactionNode | null {
  const m = recordOf(msg);
  if (m.type !== 'reaction') return null;
  const reaction = recordOf(m.reaction);
  if (!filled(reaction.message_id)) return null;
  const emoji = reaction.emoji;
  if (emoji !== undefined && emoji !== null && typeof emoji !== 'string') {
    return null;
  }
  return {
    targetId: reaction.message_id,
    emoji: typeof emoji === 'string' && emoji.trim() !== '' ? emoji : null,
  };
}

/** A customer's reaction to a message in a chat (inbound `messages` field). */
export interface ParsedWhatsAppReaction extends WhatsAppReactionNode {
  phoneNumberId: string;
  /** The sender: wa_id, else the BSUID (the same key the inbound row uses). */
  from: string;
  /** The reaction's own wamid. */
  messageId: string;
}

/**
 * The reactions of a WhatsApp `messages` delivery. Separate from
 * `parseWhatsAppMessages`: a reaction changes the message it names and is
 * never a row of its own. Entries without a sender are dropped.
 */
export function parseWhatsAppReactions(
  payload: unknown,
): ParsedWhatsAppReaction[] {
  const out: ParsedWhatsAppReaction[] = [];
  const body = recordOf(payload);
  if (body.object !== 'whatsapp_business_account') return out;
  const entries: unknown[] = Array.isArray(body.entry) ? body.entry : [];
  for (const entry of entries) {
    const changes = recordOf(entry).changes;
    for (const change of Array.isArray(changes) ? changes : []) {
      const c = recordOf(change);
      if (c.field !== 'messages') continue;
      const value = recordOf(c.value);
      const phoneNumberId = recordOf(value.metadata).phone_number_id;
      if (!filled(phoneNumberId) && typeof phoneNumberId !== 'number') continue;
      const messages = Array.isArray(value.messages) ? value.messages : [];
      for (const msg of messages) {
        const node = reactionOf(msg);
        if (!node) continue;
        const m = recordOf(msg);
        const from = filled(m.from)
          ? m.from
          : filled(m.from_user_id)
            ? m.from_user_id
            : '';
        if (from === '') continue;
        out.push({
          ...node,
          phoneNumberId: String(phoneNumberId),
          from,
          messageId: filled(m.id) ? m.id : '',
        });
      }
    }
  }
  return out;
}

/** One error Meta attached to a `failed` status (`statuses[].errors[]`). */
export interface ParsedWhatsAppStatusError {
  code: number;
  title: string | null;
  message: string | null;
  /** `error_data.details`: Meta's longer explanation. */
  details: string | null;
}

/** What Meta reported about one message WE sent (a delivery receipt). */
export interface ParsedWhatsAppStatus {
  phoneNumberId: string;
  /** The wamid of the outbound message. */
  messageId: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  timestamp: Date;
  recipientId: string;
  errors: ParsedWhatsAppStatusError[];
  /** Our own tag (`biz_opaque_callback_data`), when the send carried one. */
  tag?: string;
}

const STATUS_VALUES = new Set(['sent', 'delivered', 'read', 'failed']);

const textOrNull = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v : null;

/**
 * A number, or a string that holds one. `''`, `true`, `[]` and `null` are not
 * numbers even though `Number()` would turn them into 0 or 1. Null when there
 * is no finite number to read.
 */
function numberOrNull(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Flatten the `value.statuses[]` of a WhatsApp `messages` change into delivery
 * receipts. Separate from `parseWhatsAppMessages` (which skips status-only
 * callbacks) and from the template-field parser: statuses ride on the
 * `messages` field but are not messages and not template updates.
 *
 * Any other `status` (`deleted`, `warning`, ...) is dropped, and so is an
 * entry without a message id or a readable time. `timestamp` is unix seconds.
 */
export function parseWhatsAppStatuses(payload: any): ParsedWhatsAppStatus[] {
  const out: ParsedWhatsAppStatus[] = [];
  if (payload?.object !== 'whatsapp_business_account') return out;
  const entries = Array.isArray(payload.entry) ? payload.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      if (change?.field !== 'messages') continue;
      const value = change.value;
      const phoneNumberId = value?.metadata?.phone_number_id;
      const statuses = value?.statuses;
      if (!phoneNumberId || !Array.isArray(statuses)) continue;
      for (const s of statuses) {
        const status = typeof s?.status === 'string' ? s.status : '';
        if (!STATUS_VALUES.has(status)) continue;
        const messageId = typeof s?.id === 'string' ? s.id : '';
        if (messageId === '') continue;
        // Missing means "now". Anything else must be a number or a numeric
        // string, and must make a real Date (1e20 seconds does not).
        const seconds =
          s?.timestamp == null ? Date.now() / 1000 : numberOrNull(s.timestamp);
        if (seconds === null) continue;
        const timestamp = new Date(seconds * 1000);
        if (Number.isNaN(timestamp.getTime())) continue;
        const errors: ParsedWhatsAppStatusError[] = [];
        for (const e of Array.isArray(s?.errors) ? s.errors : []) {
          const code = numberOrNull(e?.code);
          if (code === null) continue;
          errors.push({
            code,
            title: textOrNull(e?.title),
            message: textOrNull(e?.message),
            details: textOrNull(e?.error_data?.details),
          });
        }
        const tag = textOrNull(
          (s as { biz_opaque_callback_data?: unknown })
            .biz_opaque_callback_data,
        );
        out.push({
          phoneNumberId: String(phoneNumberId),
          messageId,
          status: status as ParsedWhatsAppStatus['status'],
          timestamp,
          recipientId: String(s?.recipient_id ?? ''),
          errors,
          ...(tag ? { tag } : {}),
        });
      }
    }
  }
  return out;
}
