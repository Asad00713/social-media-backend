// The arithmetic of a campaign's report. Hand-written: our own definitions.

import type { FailReason } from './send-outcome';
import { META_LIMIT_REST_MS, RETRYABLE } from './send-outcome';

export interface FailedGroup {
  reason: string;
  people: number;
  /** The last of them to fail. */
  lastFailedAt: Date;
  /** How many failed within Meta's day of rest: a retry now skips them. */
  resting: number;
}

export interface NotDelivered {
  reason: string;
  people: number;
  canRetry: boolean;
  /** When the last of `retryLater` can be tried; null when nobody has to wait. */
  retryFrom: string | null;
  /** How many Meta's daily cap per person still holds back. */
  retryLater: number;
}

export function notDelivered(groups: FailedGroup[], now: Date): NotDelivered[] {
  return groups
    .map((g) => {
      const canRetry = RETRYABLE.includes(g.reason as FailReason);
      const from =
        g.reason === 'meta_limit' && g.resting > 0
          ? new Date(g.lastFailedAt.getTime() + META_LIMIT_REST_MS)
          : null;
      const isResting = from !== null && from > now;
      return {
        reason: g.reason,
        people: g.people,
        canRetry,
        retryFrom: isResting ? from.toISOString() : null,
        retryLater: isResting ? g.resting : 0,
      };
    })
    .sort((a, b) => b.people - a.people || a.reason.localeCompare(b.reason));
}

/** Cost per reply or per click; null while there is none. */
export const costPer = (usd: number, count: number | null): number | null =>
  count ? Math.round((usd / count) * 10_000) / 10_000 : null;
