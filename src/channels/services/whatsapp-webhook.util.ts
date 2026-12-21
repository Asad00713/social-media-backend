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
  /** Placeholder text for non-media, non-text messages (location/contacts). */
  note?: string;
  referral?: Record<string, any>;
  /** The wamid this message answers (`context.id`); absent when it answers nothing. */
  parentMessageId?: string;
}

/** Placeholder text for a non-media, non-text message we cannot render. */
export function noteOf(type: string): string | undefined {
  if (type === 'location') return '📍 Location';
  if (type === 'contacts') return '👤 Contact';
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
        const note = type ? noteOf(type) : undefined;

        if (type === 'text' && typeof msg?.text?.body === 'string') {
          out.push({ ...base, text: String(msg.text.body), isText: true });
        } else if (mediaNode) {
          out.push({
            ...base,
            text: mediaNode.caption ?? '',
            isText: false,
            media: mediaNode,
          });
        } else if (note) {
          out.push({ ...base, text: '', isText: false, note });
        }
        // else: unsupported (reaction/button/system/...) — skip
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
        out.push({
          phoneNumberId: String(phoneNumberId),
          messageId,
          status: status as ParsedWhatsAppStatus['status'],
          timestamp,
          recipientId: String(s?.recipient_id ?? ''),
          errors,
        });
      }
    }
  }
  return out;
}
