// What a failed send means for the person and for the campaign.
// Hand-written: Meta's codes are facts, what we do about each is our own rule.
// https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes

import { isMetaGraphError } from '../../channels/services/meta-graph';
import type { PauseReason } from '../../drizzle/schema/whatsapp-campaigns.schema';

/** Why one person didn't get the message, stored on their row. */
export const FAIL_REASONS = [
  'not_on_whatsapp',
  'meta_limit',
  'opted_out',
  'experiment',
  'country',
  'values',
  'temporary',
  'no_answer',
  'other',
] as const;
export type FailReason = (typeof FAIL_REASONS)[number];

export type SendOutcome =
  /** This person can't get it now. */
  | { kind: 'failed'; reason: FailReason; code: number | null }
  /** It surely didn't go: send again soon. */
  | { kind: 'retry'; code: number | null }
  /** It may have gone: Meta's receipt decides. */
  | { kind: 'unclear' }
  /** Too many messages for now; not the person's fault. */
  | { kind: 'wait'; scope: 'person' | 'number'; code: number }
  /** Nobody would get it: the campaign stops here and says why. */
  | { kind: 'pause'; reason: MetaPause; code: number };

type MetaPause = Exclude<PauseReason, 'user'>;

const PAUSES: Record<number, MetaPause> = {
  132001: 'template_missing',
  132015: 'template_paused',
  132016: 'template_disabled',
  131042: 'payment',
  368: 'account_restricted',
  131031: 'account_restricted',
  131048: 'limited',
  131064: 'limited',
  131053: 'media',
  // The token or the number itself.
  3: 'number',
  10: 'number',
  190: 'number',
  131005: 'number',
  131045: 'number',
  133010: 'number',
  // Marketing is refused for this account.
  131063: 'refused',
};

const FAILS: Record<number, FailReason> = {
  131026: 'not_on_whatsapp',
  131049: 'meta_limit',
  131066: 'meta_limit',
  131050: 'opted_out',
  130472: 'experiment',
  130497: 'country',
  132000: 'values',
  132005: 'values',
  132007: 'values',
  132012: 'values',
  132018: 'values',
};

const NUMBER_BUSY = new Set([4, 17, 341, 613, 80007, 130429]);
const PERSON_BUSY = 131056;
const TEMPORARY = new Set([1, 2, 131000, 131016, 131057, 133004]);

/** Failures that end before the request can leave: it surely didn't go. */
const NEVER_LEFT = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** From an answer of Meta, or from the errors of a `failed` receipt. */
export function outcomeOfCode(code: number | null): SendOutcome {
  if (code === null) return { kind: 'failed', reason: 'other', code };
  if (PAUSES[code]) return { kind: 'pause', reason: PAUSES[code], code };
  if (code >= 200 && code < 300)
    return { kind: 'pause', reason: 'number', code };
  if (NUMBER_BUSY.has(code)) return { kind: 'wait', scope: 'number', code };
  if (code === PERSON_BUSY) return { kind: 'wait', scope: 'person', code };
  if (TEMPORARY.has(code)) return { kind: 'retry', code };
  return { kind: 'failed', reason: FAILS[code] ?? 'other', code };
}

/** The runtime's code, however deep `fetch` wrapped it. */
function networkCodeOf(err: unknown): string | null {
  let at: unknown = err;
  for (let depth = 0; depth < 5 && at instanceof Error; depth += 1) {
    const code = (at as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    at = at.cause;
  }
  return null;
}

export function outcomeOfError(err: unknown): SendOutcome {
  if (!isMetaGraphError(err)) return { kind: 'unclear' };
  if (err.type === 'NETWORK') {
    return NEVER_LEFT.has(networkCodeOf(err) ?? '')
      ? { kind: 'retry', code: null }
      : { kind: 'unclear' };
  }
  // A gateway's own page: Meta may have taken the message behind it.
  if (err.code === null && err.httpStatus >= 500) return { kind: 'unclear' };
  return outcomeOfCode(err.code);
}

export const MAX_TRIES = 3;
const MINUTE = 60_000;
/** After the first and second try that surely didn't go. */
const GAPS = [1, 5].map((m) => m * MINUTE);

/** When to send again after `tries` attempts; null = that was the last one. */
export function nextTryAt(tries: number, now: Date): Date | null {
  if (tries >= MAX_TRIES) return null;
  return new Date(now.getTime() + (GAPS[tries - 1] ?? GAPS[0]));
}

export const META_LIMIT_REST_MS = 24 * 60 * MINUTE;

/** Whom "Try again" sends to. The others would fail the same way again. */
export const RETRYABLE: readonly FailReason[] = [
  'meta_limit',
  'temporary',
  'no_answer',
  'other',
];
