// Hand-rolled on purpose (no package applies): these are our own contact
// rules (caps, what an import row may drop, the error copy). Phone parsing and
// email checks are delegated to libphonenumber-js and class-validator.

import { isEmail } from 'class-validator';
import { isSupportedCountry } from 'libphonenumber-js/min';
import type { CountryCode } from 'libphonenumber-js/min';
import { validationFailed } from '../../../whatsapp-templates/whatsapp-template-errors';
import { parseWhatsAppNumber } from '../../../whatsapp-templates/lib/template-phone';
import type { TemplateIssue } from '../../../whatsapp-templates/types/template-api.types';
import type {
  ContactImportFormat,
  ContactSource,
} from '../../../drizzle/schema/contacts.schema';

export const CONTACT_CAP = 10_000;
export const IMPORT_ROWS_MAX = 10_000;
export const IMPORT_BATCH_MAX = 500;
export const NAME_MAX = 255;
export const PHONE_INPUT_MAX = 32;
export const EMAIL_MAX = 320;
export const TAG_MAX = 40;
export const TAGS_MAX = 20;
export const KNOWN_SYNC_EVERY_MS = 600_000;

export type InvalidReason =
  | 'no_phone_or_email'
  | 'phone_invalid'
  | 'email_invalid';

export interface CleanContact {
  name: string | null;
  phoneE164: string | null;
  email: string | null;
  tags: string[];
}

export interface ImportRowInput {
  name?: string;
  phone?: string;
  email?: string;
  tags?: string[];
  optedIn?: boolean;
}

const PHONE_ISSUE: TemplateIssue = {
  path: 'phone',
  rule: 'phone.invalid',
  message: 'Enter a valid phone number with its country code.',
};
const EMAIL_ISSUE: TemplateIssue = {
  path: 'email',
  rule: 'email.invalid',
  message: 'Enter a valid email address.',
};
const REQUIRED_ISSUE: TemplateIssue = {
  path: 'phone',
  rule: 'contact.required',
  message: 'Add a phone number or an email.',
};

/** Trimmed text, or null when nothing is left. */
function trimOrNull(v: string | null | undefined): string | null {
  const t = (v ?? '').trim();
  return t === '' ? null : t;
}

export function cleanName(v: string | null | undefined): string | null {
  return trimOrNull(v);
}

/** Trim, drop empties, dedupe case-insensitively; the first casing is kept. */
export function cleanTags(tags: string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags ?? []) {
    const tag = raw.trim();
    if (tag === '') continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

/** Swap each tag for the casing already stored in the workspace. */
export function canonicalTags(
  tags: string[],
  known: Map<string, string>,
): string[] {
  return tags.map((t) => known.get(t.toLowerCase()) ?? t);
}

function parsePhone(
  raw: string | null | undefined,
  country?: CountryCode,
): { given: boolean; e164: string | null } {
  const text = trimOrNull(raw);
  if (text === null) return { given: false, e164: null };
  const parsed = parseWhatsAppNumber(text, country);
  return { given: true, e164: parsed.ok ? parsed.e164 : null };
}

function parseEmail(raw: string | null | undefined): {
  given: boolean;
  email: string | null;
} {
  const text = trimOrNull(raw);
  if (text === null) return { given: false, email: null };
  return { given: true, email: isEmail(text) ? text : null };
}

/**
 * One import row. A bad phone next to a good email (or the reverse) is kept
 * with the bad field dropped; the row is refused only when nothing usable is
 * left.
 */
export function cleanImportRow(
  row: ImportRowInput,
  country?: CountryCode,
):
  | { ok: true; contact: CleanContact; optedIn: boolean }
  | { ok: false; reason: InvalidReason } {
  const phone = parsePhone(row.phone, country);
  const email = parseEmail(row.email);
  if (phone.e164 === null && email.email === null) {
    if (phone.given) return { ok: false, reason: 'phone_invalid' };
    if (email.given) return { ok: false, reason: 'email_invalid' };
    return { ok: false, reason: 'no_phone_or_email' };
  }
  return {
    ok: true,
    contact: {
      name: cleanName(row.name),
      phoneE164: phone.e164,
      email: email.email,
      tags: cleanTags(row.tags),
    },
    optedIn: row.optedIn === true,
  };
}

/** A hand-typed contact: unlike an import, a bad field is never dropped quietly. */
export function cleanManualContact(
  i: {
    name?: string | null;
    phone?: string | null;
    email?: string | null;
    tags?: string[];
  },
  country?: CountryCode,
):
  | { ok: true; contact: CleanContact }
  | { ok: false; issues: TemplateIssue[] } {
  const phone = parsePhone(i.phone, country);
  const email = parseEmail(i.email);
  const issues: TemplateIssue[] = [];
  if (!phone.given && !email.given) issues.push({ ...REQUIRED_ISSUE });
  if (phone.given && phone.e164 === null) issues.push({ ...PHONE_ISSUE });
  if (email.given && email.email === null) issues.push({ ...EMAIL_ISSUE });
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    contact: {
      name: cleanName(i.name),
      phoneE164: phone.e164,
      email: email.email,
      tags: cleanTags(i.tags),
    },
  };
}

/** `undefined` stays undefined; a code the phone library does not know is a 422. */
export function toCountry(v: string | undefined): CountryCode | undefined {
  if (v === undefined) return undefined;
  const code = v.trim().toUpperCase();
  if (!isSupportedCountry(code)) {
    throw validationFailed([
      {
        path: 'defaultCountry',
        rule: 'country.invalid',
        message: 'That country isn’t supported.',
      },
    ]);
  }
  return code;
}

/** The digits of a search term, without leading zeros (a national "0300" matches "+92300"). */
export function phoneSearchDigits(q: string): string {
  return q.replace(/\D/g, '').replace(/^0+/, '');
}

/** Only a csv can be a Google export; a vCard is a vCard whoever made it. */
export function sourceOfImport(
  format: ContactImportFormat,
  isGoogle: boolean,
): Extract<ContactSource, 'csv' | 'vcard' | 'google_csv'> {
  if (format === 'vcard') return 'vcard';
  return isGoogle ? 'google_csv' : 'csv';
}
