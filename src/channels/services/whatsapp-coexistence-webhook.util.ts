import type {
  ContactCard,
  SharedLocation,
} from '../../inbox/conversations/dto/contract';
import {
  cardOf,
  contextIdOf,
  mediaOf,
  reactionOf,
  type ParsedWhatsAppMedia,
  type WhatsAppReactionNode,
} from './whatsapp-webhook.util';

/**
 * Parsers for the WhatsApp Business app "coexistence" webhook fields. Every
 * function here is pure, never throws, and drops malformed entries instead of
 * guessing: Meta may omit the phone number (BSUID only), and one history
 * delivery can hold thousands of messages, so a bad entry must not cost the
 * rest of the delivery.
 */

export type WhatsAppIngestField =
  | 'messages'
  | 'smb_message_echoes'
  | 'history'
  | 'smb_app_state_sync'
  | 'account_update';

export const WHATSAPP_INGEST_FIELDS: readonly WhatsAppIngestField[] = [
  'messages',
  'smb_message_echoes',
  'history',
  'smb_app_state_sync',
  'account_update',
];

/** Queue job name per field. `whatsapp-ingest` is the name used before coexistence. */
export const WHATSAPP_INGEST_JOB = {
  messages: 'whatsapp-ingest',
  smb_message_echoes: 'whatsapp-echoes',
  history: 'whatsapp-history',
  smb_app_state_sync: 'whatsapp-state-sync',
  account_update: 'whatsapp-account-update',
} as const satisfies Record<WhatsAppIngestField, string>;

/** Meta error code for "the business declined history sharing in the app". */
const HISTORY_DECLINED_CODE = 2593109;

/** One `entry[].changes[]` item of a delivery, with the delivery cut down to it. */
export interface WhatsAppChange {
  field: WhatsAppIngestField;
  entryId: string;
  entryTime: string | null;
  phoneNumberId: string | null;
  displayPhoneNumber: string | null;
  value: any;
  /** The delivery reduced to this one entry + change; every other entry key is kept. */
  payload: {
    object: 'whatsapp_business_account';
    entry: [Record<string, unknown>];
  };
}

// ---- small helpers ---------------------------------------------------------

const isRecord = (v: unknown): v is Record<string, any> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const arrayOf = (v: unknown): any[] => (Array.isArray(v) ? v : []);

const textOrNull = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v : null;

/** A finite number, or a string holding one; otherwise null. */
function numberOrNull(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Unix seconds (number or numeric string) → Date. Missing or unreadable → now. */
function dateOf(seconds: unknown): Date {
  const n = numberOrNull(seconds);
  if (n === null) return new Date();
  const d = new Date(n * 1000);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

/** Only the digits of a phone number or wa_id; '' for anything that is not text or a number. */
export function digitsOf(v: unknown): string {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  return String(v).replace(/\D/g, '');
}

/**
 * The key a contact is stored under: the digits of the wa_id when there are
 * any, else the business-scoped user id (BSUID), else null (cannot be keyed).
 */
export function contactKeyOf(waId: unknown, userId: unknown): string | null {
  const digits = digitsOf(waId);
  if (digits !== '') return digits;
  return typeof userId === 'string' && userId.trim() !== ''
    ? userId.trim()
    : null;
}

/** A thread id is a phone number (digits, maybe with a +) or a BSUID like `US.123`. */
const looksLikePhone = (v: unknown): boolean =>
  (typeof v === 'string' || typeof v === 'number') &&
  /^\+?\d+$/.test(String(v).trim());

// ---- splitting a delivery --------------------------------------------------

/**
 * Split one delivery into one item per change we handle. Fields we do not
 * ingest (template updates, ...) and objects other than
 * `whatsapp_business_account` are dropped.
 */
export function splitWhatsAppChanges(body: unknown): WhatsAppChange[] {
  const out: WhatsAppChange[] = [];
  if (!isRecord(body) || body.object !== 'whatsapp_business_account') {
    return out;
  }
  for (const entry of arrayOf(body.entry)) {
    if (!isRecord(entry)) continue;
    for (const change of arrayOf(entry.changes)) {
      if (!isRecord(change)) continue;
      const field = change.field as WhatsAppIngestField;
      if (!WHATSAPP_INGEST_FIELDS.includes(field)) continue;
      const value = change.value ?? {};
      const metadata = isRecord(value) ? value.metadata : undefined;
      out.push({
        field,
        entryId: String(entry.id ?? ''),
        entryTime: entry.time == null ? null : String(entry.time),
        phoneNumberId: textOrNull(metadata?.phone_number_id)
          ? String(metadata.phone_number_id)
          : null,
        displayPhoneNumber: textOrNull(metadata?.display_phone_number)
          ? String(metadata.display_phone_number)
          : null,
        value,
        payload: {
          object: 'whatsapp_business_account',
          entry: [{ ...entry, changes: [change] }],
        },
      });
    }
  }
  return out;
}

// ---- smb_message_echoes ----------------------------------------------------

export interface ParsedEcho {
  phoneNumberId: string;
  messageId: string;
  contactKey: string;
  timestamp: Date;
  text: string;
  isText: boolean;
  media?: ParsedWhatsAppMedia;
  /** The text of a location / contacts echo: the place or contact name. */
  note?: string;
  location?: SharedLocation;
  contact?: ContactCard;
  /** The wamid this echo answers (`context.id`); absent when it answers nothing. */
  parentMessageId?: string;
}

/**
 * Messages the business sent from the phone app (`smb_message_echoes`). Edit,
 * revoke and unknown types are skipped here (edits/revokes go through
 * `parseEditsAndRevokes`), and so is an echo with no id or no contact.
 */
export function parseEchoes(change: WhatsAppChange): ParsedEcho[] {
  const out: ParsedEcho[] = [];
  if (change.field !== 'smb_message_echoes' || !change.phoneNumberId) {
    return out;
  }
  const value = change.value;
  const fallbackUserId = arrayOf(value?.contacts)[0]?.user_id;
  for (const echo of arrayOf(value?.message_echoes)) {
    if (!isRecord(echo)) continue;
    const messageId = textOrNull(echo.id);
    const contactKey = contactKeyOf(echo.to, echo.to_user_id ?? fallbackUserId);
    if (!messageId || !contactKey) continue;
    const type = typeof echo.type === 'string' ? echo.type : '';
    // Meta's smb_message_echoes reference lists no per-message `context`: read
    // defensively in case Meta sends it, not because it is documented.
    const parentMessageId = contextIdOf(echo);
    const base = {
      phoneNumberId: change.phoneNumberId,
      messageId,
      contactKey,
      timestamp: dateOf(echo.timestamp),
      ...(parentMessageId ? { parentMessageId } : {}),
    };
    const media = mediaOf(type, echo[type]);
    const card = cardOf(type, echo);
    if (type === 'text' && typeof echo.text?.body === 'string') {
      out.push({ ...base, text: echo.text.body, isText: true });
    } else if (media) {
      out.push({ ...base, text: media.caption ?? '', isText: false, media });
    } else if (card) {
      out.push({ ...base, text: '', isText: false, ...card });
    }
  }
  return out;
}

// ---- reactions the business made in the app --------------------------------

/** A reaction the business set or removed in the WhatsApp Business app. */
export interface ParsedEchoReaction extends WhatsAppReactionNode {
  phoneNumberId: string;
}

/**
 * `reaction` echoes: the business reacted on the phone. Theirs is ours, so
 * the inbox stores it under the actor key 'me'. Meta's echo reference lists
 * the same `reaction` node as an inbound message; read defensively all the
 * same, and drop an echo that has no target.
 */
export function parseEchoReactions(
  change: WhatsAppChange,
): ParsedEchoReaction[] {
  const out: ParsedEchoReaction[] = [];
  if (change.field !== 'smb_message_echoes' || !change.phoneNumberId) {
    return out;
  }
  const value: unknown = change.value;
  const echoes: unknown = isRecord(value) ? value.message_echoes : undefined;
  for (const echo of arrayOf(echoes)) {
    const node = reactionOf(echo);
    if (node) out.push({ ...node, phoneNumberId: change.phoneNumberId });
  }
  return out;
}

// ---- edits and revokes -----------------------------------------------------

export interface ParsedEdit {
  phoneNumberId: string;
  originalMessageId: string;
  text: string | null;
  at: Date;
}

export interface ParsedRevoke {
  phoneNumberId: string;
  originalMessageId: string;
  at: Date;
}

const CAPTION_TYPES = ['image', 'video', 'document'] as const;

/** The new text of an edit: the text body, else a media caption, else null. */
function editedTextOf(message: unknown): string | null {
  if (!isRecord(message)) return null;
  if (typeof message.text?.body === 'string') return message.text.body;
  for (const type of CAPTION_TYPES) {
    const caption = message[type]?.caption;
    if (typeof caption === 'string') return caption;
  }
  return null;
}

/**
 * `edit` and `revoke` messages. They arrive on `messages` (the customer
 * edited or deleted theirs) and on `smb_message_echoes` (the business did it
 * in the phone app). Plain messages are ignored.
 */
export function parseEditsAndRevokes(change: WhatsAppChange): {
  edits: ParsedEdit[];
  revokes: ParsedRevoke[];
} {
  const edits: ParsedEdit[] = [];
  const revokes: ParsedRevoke[] = [];
  const list =
    change.field === 'messages'
      ? change.value?.messages
      : change.field === 'smb_message_echoes'
        ? change.value?.message_echoes
        : undefined;
  if (!change.phoneNumberId) return { edits, revokes };
  for (const msg of arrayOf(list)) {
    if (!isRecord(msg)) continue;
    if (msg.type === 'edit') {
      const originalMessageId = textOrNull(msg.edit?.original_message_id);
      if (!originalMessageId) continue;
      edits.push({
        phoneNumberId: change.phoneNumberId,
        originalMessageId,
        text: editedTextOf(msg.edit?.message),
        at: dateOf(msg.timestamp),
      });
    } else if (msg.type === 'revoke') {
      const originalMessageId = textOrNull(msg.revoke?.original_message_id);
      if (!originalMessageId) continue;
      revokes.push({
        phoneNumberId: change.phoneNumberId,
        originalMessageId,
        at: dateOf(msg.timestamp),
      });
    }
  }
  return { edits, revokes };
}

// ---- history ---------------------------------------------------------------

export interface ParsedHistoryMessage {
  messageId: string;
  contactKey: string;
  waId: string | null;
  fromMe: boolean;
  timestamp: Date;
  text: string;
  kind: 'text' | 'placeholder' | 'media' | 'note';
  media?: ParsedWhatsAppMedia;
  /** kind 'note': a shared location, when its coordinates are readable. */
  location?: SharedLocation;
  /** kind 'note': the first shared contact, when it has a name. */
  contact?: ContactCard;
  status: string | null;
  /** The wamid this message answers (`context.id`); absent when it answers nothing. */
  parentMessageId?: string;
}

export type ParsedHistoryItem =
  | {
      kind: 'chunk';
      phase: number;
      chunkOrder: number;
      progress: number;
      messages: ParsedHistoryMessage[];
    }
  | { kind: 'declined' }
  | { kind: 'error'; code: number; message: string | null }
  | { kind: 'media'; messages: ParsedHistoryMessage[] };

const clampProgress = (v: unknown): number => {
  const n = numberOrNull(v);
  return n === null ? 0 : Math.min(100, Math.max(0, n));
};

/** Classify one message of a history thread; null when it cannot be stored. */
function historyMessageOf(
  msg: any,
  contactKey: string,
  waId: string | null,
  businessDigits: string,
): ParsedHistoryMessage | null {
  if (!isRecord(msg)) return null;
  const messageId = textOrNull(msg.id);
  if (!messageId) return null;
  const type = typeof msg.type === 'string' ? msg.type : '';
  const fromDigits = digitsOf(msg.from);
  const fromMe =
    businessDigits !== ''
      ? fromDigits === businessDigits
      : !msg.from_user_id && fromDigits !== (waId ?? '');
  // Meta's history reference lists no per-message `context`: read defensively
  // in case Meta sends it, not because it is documented.
  const parentMessageId = contextIdOf(msg);
  const base = {
    messageId,
    contactKey,
    waId,
    fromMe,
    timestamp: dateOf(msg.timestamp),
    status: textOrNull(msg.history_context?.status),
    ...(parentMessageId ? { parentMessageId } : {}),
  };
  const media = mediaOf(type, msg[type]);
  const card = cardOf(type, msg);
  if (type === 'media_placeholder') {
    return { ...base, kind: 'placeholder', text: '' };
  }
  if (media && media.mediaId !== '') {
    return { ...base, kind: 'media', text: media.caption ?? '', media };
  }
  if (type === 'text' && typeof msg.text?.body === 'string') {
    return { ...base, kind: 'text', text: msg.text.body };
  }
  if (card) {
    const { note, ...data } = card;
    return { ...base, kind: 'note', text: note, ...data };
  }
  return null;
}

/**
 * The `history` field: chunks of past chats, the "declined" / error signals,
 * and the follow-up delivery that carries media ids (last 14 days only). Chunks
 * may arrive out of order: the caller sorts by `chunkOrder`.
 */
export function parseHistory(change: WhatsAppChange): ParsedHistoryItem[] {
  const out: ParsedHistoryItem[] = [];
  if (change.field !== 'history') return out;
  const value = change.value;
  const businessDigits = digitsOf(
    value?.metadata?.display_phone_number ?? change.displayPhoneNumber,
  );

  for (const entry of arrayOf(value?.history)) {
    if (!isRecord(entry)) continue;
    const errors = arrayOf(entry.errors).filter(isRecord);
    if (errors.length > 0) {
      for (const e of errors) {
        const code = numberOrNull(e.code);
        if (code === null) continue;
        out.push(
          code === HISTORY_DECLINED_CODE
            ? { kind: 'declined' }
            : { kind: 'error', code, message: textOrNull(e.message) },
        );
      }
      continue;
    }
    const phase = numberOrNull(entry.metadata?.phase);
    const chunkOrder = numberOrNull(entry.metadata?.chunk_order);
    if (phase === null || chunkOrder === null) continue;
    const messages: ParsedHistoryMessage[] = [];
    for (const thread of arrayOf(entry.threads)) {
      if (!isRecord(thread)) continue;
      const ctx = isRecord(thread.context) ? thread.context : {};
      // `thread.id` is the phone number, or the BSUID when the phone is hidden.
      const rawWaId =
        ctx.wa_id ?? (looksLikePhone(thread.id) ? thread.id : undefined);
      const userId =
        ctx.user_id ?? (looksLikePhone(thread.id) ? undefined : thread.id);
      const contactKey = contactKeyOf(rawWaId, userId);
      if (!contactKey) continue;
      const waId = digitsOf(rawWaId) || null;
      for (const msg of arrayOf(thread.messages)) {
        const parsed = historyMessageOf(msg, contactKey, waId, businessDigits);
        if (parsed) messages.push(parsed);
      }
    }
    out.push({
      kind: 'chunk',
      phase,
      chunkOrder,
      progress: clampProgress(entry.metadata?.progress),
      messages,
    });
  }

  const followUp: ParsedHistoryMessage[] = [];
  for (const echo of arrayOf(value?.message_echoes)) {
    if (!isRecord(echo)) continue;
    const fromMe =
      businessDigits !== ''
        ? digitsOf(echo.from) === businessDigits
        : !echo.from_user_id;
    const contactKey = fromMe
      ? contactKeyOf(echo.to, echo.to_user_id)
      : contactKeyOf(echo.from, echo.from_user_id);
    if (!contactKey) continue;
    const waId = digitsOf(fromMe ? echo.to : echo.from) || null;
    const parsed = historyMessageOf(echo, contactKey, waId, businessDigits);
    if (parsed?.kind === 'media') {
      // The direction was decided above from the same rule; keep it.
      followUp.push({ ...parsed, fromMe });
    }
  }
  if (followUp.length > 0) out.push({ kind: 'media', messages: followUp });
  return out;
}

// ---- smb_app_state_sync ----------------------------------------------------

export interface ParsedContact {
  action: 'add' | 'remove';
  contactKey: string;
  waId: string | null;
  userId: string | null;
  fullName: string | null;
  firstName: string | null;
  at: Date;
}

/** The width of the contact name columns; a longer name would fail the whole batch. */
const CONTACT_NAME_MAX = 255;

const nameOf = (v: unknown): string | null =>
  textOrNull(v)?.slice(0, CONTACT_NAME_MAX) ?? null;

/** Contacts of the phone app: the initial dump and later add/edit/remove. */
export function parseStateSync(change: WhatsAppChange): ParsedContact[] {
  const out: ParsedContact[] = [];
  if (change.field !== 'smb_app_state_sync') return out;
  for (const item of arrayOf(change.value?.state_sync)) {
    if (!isRecord(item) || item.type !== 'contact') continue;
    if (item.action !== 'add' && item.action !== 'remove') continue;
    const contact = isRecord(item.contact) ? item.contact : {};
    const contactKey = contactKeyOf(contact.phone_number, contact.user_id);
    if (!contactKey) continue;
    out.push({
      action: item.action,
      contactKey,
      waId: digitsOf(contact.phone_number) || null,
      userId: textOrNull(contact.user_id),
      fullName: nameOf(contact.full_name),
      firstName: nameOf(contact.first_name),
      at: dateOf(item.metadata?.timestamp),
    });
  }
  return out;
}

// ---- account_update --------------------------------------------------------

export interface ParsedAccountUpdate {
  event: string;
  wabaId: string | null;
  reason: string | null;
  initiatedBy: string | null;
  at: Date;
}

/** Connection lifecycle of the number (PARTNER_ADDED / PARTNER_REMOVED / ...). */
export function parseAccountUpdate(
  change: WhatsAppChange,
): ParsedAccountUpdate | null {
  if (change.field !== 'account_update') return null;
  const value = change.value;
  const event = textOrNull(value?.event);
  if (!event) return null;
  const info = isRecord(value?.disconnection_info)
    ? value.disconnection_info
    : {};
  // `entry.id` of a whatsapp_business_account delivery is the WABA, so it is
  // the fallback for EVERY event without `waba_info` (a PARTNER_REMOVED
  // without it was skipped, leaving a dead number looking connected). Only
  // our own stored WABA ids match a channel, so a wrong id matches nothing.
  const wabaId =
    textOrNull(value?.waba_info?.waba_id) ?? textOrNull(change.entryId);
  return {
    event,
    wabaId,
    reason: textOrNull(info.reason),
    initiatedBy:
      textOrNull(info.initiated_by) ?? textOrNull(value?.initiated_by),
    at: dateOf(change.entryTime),
  };
}

// ---- dedup keys ------------------------------------------------------------

const idsOf = (list: unknown): string[] =>
  arrayOf(list)
    .map((m) => (isRecord(m) ? textOrNull(m.id) : null))
    .filter((id): id is string => id !== null);

/**
 * Every id that identifies this change, for the job-level dedup in the webhook
 * controller (which also mixes in the field). A history chunk is keyed on its
 * phase, chunk order and every message id, so two chunks that share a first
 * message are still different jobs.
 *
 * The phone number id (else the WABA) is a key of every field: contact and
 * chunk keys are not unique across businesses, so two businesses adding the
 * same customer in the same second shared one dedup id and the second was
 * dropped for 24 h. A change with no key of its own still gets none: the
 * number alone would collapse every such change of that number into one.
 */
export function dedupKeysOf(change: WhatsAppChange): string[] {
  const keys = ownDedupKeysOf(change);
  if (keys.length === 0) return keys;
  const scope = change.phoneNumberId ?? textOrNull(change.entryId);
  return scope ? [...keys, scope] : keys;
}

/** The keys of the change itself, before the number is mixed in. */
function ownDedupKeysOf(change: WhatsAppChange): string[] {
  const value = change.value;
  switch (change.field) {
    case 'messages':
      return idsOf(value?.messages);
    case 'smb_message_echoes':
      return idsOf(value?.message_echoes);
    case 'history': {
      const keys: string[] = [];
      for (const entry of arrayOf(value?.history)) {
        if (!isRecord(entry)) continue;
        for (const e of arrayOf(entry.errors)) {
          const code = numberOrNull(e?.code);
          if (code === null) continue;
          keys.push(`err${code}`);
        }
        const phase = numberOrNull(entry.metadata?.phase);
        const chunkOrder = numberOrNull(entry.metadata?.chunk_order);
        if (phase !== null) keys.push(`p${phase}`);
        if (chunkOrder !== null) keys.push(`c${chunkOrder}`);
        for (const thread of arrayOf(entry.threads)) {
          if (isRecord(thread)) keys.push(...idsOf(thread.messages));
        }
      }
      keys.push(...idsOf(value?.message_echoes));
      return keys;
    }
    case 'smb_app_state_sync': {
      // The raw timestamp, not the parsed one: a missing timestamp parses to
      // "now", which would make a replay a different key.
      const keys: string[] = [];
      for (const item of arrayOf(value?.state_sync)) {
        if (!isRecord(item) || item.type !== 'contact') continue;
        const contact = isRecord(item.contact) ? item.contact : {};
        const contactKey = contactKeyOf(contact.phone_number, contact.user_id);
        if (!contactKey || typeof item.action !== 'string') continue;
        keys.push(
          `${item.action}:${contactKey}:${String(item.metadata?.timestamp ?? '')}`,
        );
      }
      return keys;
    }
    case 'account_update': {
      const event = textOrNull(value?.event);
      if (!event) return [];
      const waba = textOrNull(value?.waba_info?.waba_id) ?? change.entryId;
      return [`${event}:${waba}:${change.entryTime ?? ''}`];
    }
    default:
      return [];
  }
}
