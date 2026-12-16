// Mirrors socialmedia-frontend src/features/whatsapp-templates/lib/limits.ts; change both together.
// Meta's template limits (spec §2.1), same names and shapes on both sides. The SHAPE_* caps are server-only.
// Sizes are SI bytes (5 MB = 5,000,000): a file that passes this check is never too big for Meta.

export const NAME_MAX = 512;
export const NAME_PATTERN = /^[a-z0-9_]+$/;
export const HEADER_TEXT_MAX = 60;
export const BODY_MAX = 1024;
export const LTO_BODY_MAX = 600; // send-only
export const FOOTER_MAX = 60;
export const BUTTON_TEXT_MAX = 25;
export const URL_MAX = 2000;
export const PHONE_MAX = 20;
export const COPY_CODE_MAX = 20;
export const LTO_COPY_CODE_MAX = 15;

export const BUTTONS_MAX = {
  total: 10,
  URL: 2,
  PHONE_NUMBER: 1,
  COPY_CODE: 1,
  VOICE_CALL: 1,
  FLOW: 1,
} as const;

export const CARDS = { min: 2, max: 10, bodyMax: 160, buttonsMax: 2 } as const;

export const OTP = {
  appsMax: 5,
  packageMax: 224,
  hashLength: 11,
  expiryMin: 1,
  expiryMax: 90,
  buttonTextMax: 25,
} as const;

export const TTL = {
  AUTHENTICATION: { min: 30, max: 900, default: 600 },
  UTILITY: { min: 30, max: 43200 },
} as const;

export const MEDIA = {
  IMAGE: { mimeTypes: ['image/jpeg', 'image/png'], maxBytes: 5_000_000 },
  VIDEO: { mimeTypes: ['video/mp4', 'video/3gpp'], maxBytes: 16_000_000 },
  DOCUMENT: { mimeTypes: ['application/pdf'], maxBytes: 100_000_000 },
} as const;

export type MediaFormat = keyof typeof MEDIA;

export const TEMPLATE_CAP = { unverified: 250, verified: 6000 } as const;
export const CREATE_RATE = 100;
export const EDIT_QUOTA = { day: 1, month: 10 } as const;
export const NAME_LOCK_DAYS = 30;

/** Meta 132018: a send-time text value may hold no newline, no tab and no run of more than 4 spaces. */
export const SEND_VALUE_FORBIDDEN = /[\n\t]| {5,}/;

/** Server-only shape caps (not Meta's). A draft autosave must be able to store
 *  text that is still over Meta's limits, so the DTO caps sit well above them:
 *  they stop abuse, they do not enforce Meta's rules (validation does). */
export const SHAPE_TEXT_MAX = 4096;
export const SHAPE_LIST_MAX = 50;
