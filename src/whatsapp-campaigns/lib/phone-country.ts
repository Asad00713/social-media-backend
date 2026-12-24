import { parsePhoneNumberFromString } from 'libphonenumber-js/min';

/** The country a number really belongs to: +1 is the US, Canada and others. */
export function countryOf(phoneE164: string): string | null {
  return parsePhoneNumberFromString(phoneE164)?.country ?? null;
}

export function callingCodeOf(phoneE164: string): string | null {
  return parsePhoneNumberFromString(phoneE164)?.countryCallingCode ?? null;
}
