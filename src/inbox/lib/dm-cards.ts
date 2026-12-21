import type {
  ContactCard,
  SharedLocation,
} from '../conversations/dto/contract';

/**
 * Contact cards and locations in DMs, as stored on `inbox_items.metadata`
 * (`metadata.contact` / `metadata.location`) and shown on the timeline.
 *
 * One reader for every source: the WhatsApp webhook, echoes and history, the
 * Telegram ingest, and the timeline reading a stored row. Each takes unknown
 * input, never throws, and answers null for anything it cannot trust, so a
 * malformed card costs only the card, never the message.
 */

/** The longest name / address we keep; longer text is cut. */
const TEXT_MAX = 500;
/** The most phones / emails we keep from one card. */
const LIST_MAX = 10;
/** The digits a phone may have; the send DTO allows the same. */
export const PHONE_DIGITS_MIN = 3;
export const PHONE_DIGITS_MAX = 20;
/**
 * An extension at the end of a phone ("ext 123", "ext. 4", "x12", "#9",
 * ";ext=77", "extension 5"): cut before the digits are read, or they would
 * be read as part of the number.
 */
const PHONE_EXTENSION = /(?:;\s*ext\s*=|ext(?:ension)?\.?:?|x|#|;)\s*\d*$/i;
const EMAIL_MAX = 254;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Trimmed, non-blank text cut to TEXT_MAX; otherwise null. */
function textOf(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t === '' ? null : t.slice(0, TEXT_MAX);
}

/** A finite number, or a string holding one; otherwise null. */
function numberOf(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * `{ latitude, longitude, name?, address? }` as a SharedLocation. Null when a
 * coordinate is missing, not a finite number, or out of range.
 */
export function sharedLocationOf(raw: unknown): SharedLocation | null {
  if (!isRecord(raw)) return null;
  const latitude = numberOf(raw.latitude);
  const longitude = numberOf(raw.longitude);
  if (latitude === null || longitude === null) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  return {
    latitude,
    longitude,
    name: textOf(raw.name),
    address: textOf(raw.address),
  };
}

/**
 * Digits with an optional leading '+', any extension cut off; null when too
 * short or too long.
 */
function phoneOf(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  // Trimmed first, so the pattern needs no leading or trailing \s* (which
  // would make it quadratic on a long run of spaces).
  const t = v.trim().replace(PHONE_EXTENSION, '').trim();
  const digits = t.replace(/\D/g, '');
  if (digits.length < PHONE_DIGITS_MIN || digits.length > PHONE_DIGITS_MAX) {
    return null;
  }
  return t.startsWith('+') ? `+${digits}` : digits;
}

/** A plausible address: one '@' between non-blank parts, no spaces. */
function emailOf(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (t.length > EMAIL_MAX || /\s/.test(t)) return null;
  return /^[^@]+@[^@]+$/.test(t) ? t : null;
}

/** The distinct readable items of a list, at most LIST_MAX; [] for a non-list. */
function listOf(raw: unknown, read: (v: unknown) => string | null): string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const item of raw) {
    const v = read(item);
    if (v !== null) out.add(v);
    if (out.size >= LIST_MAX) break;
  }
  return [...out];
}

/**
 * `{ name, phones?, emails? }` as a ContactCard. Null when the name is blank:
 * a card is shown by its name. Unreadable phones / emails are dropped.
 */
export function contactCardOf(raw: unknown): ContactCard | null {
  if (!isRecord(raw)) return null;
  const name = textOf(raw.name);
  if (name === null) return null;
  return {
    name,
    phones: listOf(raw.phones, phoneOf),
    emails: listOf(raw.emails, emailOf),
  };
}

/** The text a location message stores: its name, else its address, else 'Location'. */
export function locationTextOf(location: SharedLocation | null): string {
  return location?.name ?? location?.address ?? 'Location';
}

/** The text a contact message stores: the card's name, else 'Contact'. */
export function contactTextOf(contact: ContactCard | null): string {
  return contact?.name ?? 'Contact';
}
