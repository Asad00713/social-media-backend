// The template phone rule, the same on both sides. A port of the frontend's
// `lib/phone.ts` (`parseWhatsAppNumber`): `min` metadata (number length and
// leading digits) plus the E.164 length cap. class-validator's `isPhoneNumber`
// loads the `max` metadata, which refuses numbers the frontend accepts (the
// 555-01xx fictional range among them), so a template the builder passed came
// back 422 from the server. Keep this file and the frontend's in step.

import { parsePhoneNumberFromString } from 'libphonenumber-js/min';
import type { CountryCode } from 'libphonenumber-js/min';
import { PHONE_MAX } from '../whatsapp-template-limits';

export type PhoneParse =
  | { ok: true; e164: string; international: string }
  | { ok: false; reason: 'empty' | 'no-country' | 'invalid' | 'too-long' };

/**
 * Parses a WhatsApp number the way the frontend does. A number without a
 * leading "+" needs `defaultCountry`; template buttons never pass one, so they
 * need "+" and the country code.
 */
export function parseWhatsAppNumber(
  input: string,
  defaultCountry?: CountryCode,
): PhoneParse {
  const trimmed = input.trim();
  if (trimmed === '') return { ok: false, reason: 'empty' };

  const digitCount = trimmed.replace(/\D/g, '').length;
  if (digitCount === 0) return { ok: false, reason: 'invalid' };
  // "+" plus the digits is the E.164 length; anything past the cap can never be a valid number.
  if (digitCount + 1 > PHONE_MAX) return { ok: false, reason: 'too-long' };

  if (!trimmed.startsWith('+') && !defaultCountry)
    return { ok: false, reason: 'no-country' };

  const parsed = parsePhoneNumberFromString(trimmed, defaultCountry);
  if (!parsed || !parsed.isValid()) return { ok: false, reason: 'invalid' };

  const e164 = parsed.number;
  if (e164.length > PHONE_MAX) return { ok: false, reason: 'too-long' };
  return { ok: true, e164, international: parsed.formatInternational() };
}

/** True when a template button may carry this number (no default country). */
export function isTemplatePhone(input: string): boolean {
  return parseWhatsAppNumber(input).ok;
}
