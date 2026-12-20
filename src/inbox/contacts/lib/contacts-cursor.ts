// Hand-rolled on purpose (no package applies): this is our own keyset cursor
// for the contacts list, bound to the one ordering (lower(name), id) it serves.
import { BadRequestException } from '@nestjs/common';

/**
 * Where a page of the contacts list ended.
 */
export interface ContactsCursor {
  /** `lower(name)` as SQL printed it; `null` = the unnamed tail. */
  key: string | null;
  id: string;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * A contact name is capped at 255 characters, but `lower()` can lengthen one
 * (`İ` becomes `i̇`, two code points), so the key gets room to spare.
 */
const KEY_MAX = 1020;

export function encodeContactsCursor(c: ContactsCursor): string {
  return Buffer.from(JSON.stringify({ k: c.key, i: c.id }), 'utf8').toString(
    'base64url',
  );
}

export function decodeContactsCursor(raw: string): ContactsCursor {
  const invalid = () => new BadRequestException('Invalid cursor');
  if (!raw || !/^[A-Za-z0-9_-]+$/.test(raw)) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (!parsed || typeof parsed !== 'object') throw invalid();
  const { k, i } = parsed as Record<string, unknown>;
  if (
    // Postgres rejects a NUL in a text parameter: a forged one would be a 500.
    (k !== null &&
      (typeof k !== 'string' || k.length > KEY_MAX || k.includes('\u0000'))) ||
    typeof i !== 'string' ||
    !UUID_RE.test(i)
  ) {
    throw invalid();
  }
  return { key: k, id: i };
}
