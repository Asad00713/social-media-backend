// The arithmetic of a campaign's report. Hand-written: our own definitions.

import type { FailReason } from './send-outcome';
import { META_LIMIT_REST_MS, RETRYABLE } from './send-outcome';

export interface FailedGroup {
  reason: string;
  people: number;
  /** The last of them to fail. */
  lastFailedAt: Date;
}

export interface NotDelivered {
  reason: string;
  people: number;
  canRetry: boolean;
  /** Set while Meta's daily cap per person still holds. */
  retryFrom: string | null;
}

export function notDelivered(groups: FailedGroup[], now: Date): NotDelivered[] {
  return groups
    .map((g) => {
      const canRetry = RETRYABLE.includes(g.reason as FailReason);
      const from =
        g.reason === 'meta_limit'
          ? new Date(g.lastFailedAt.getTime() + META_LIMIT_REST_MS)
          : null;
      return {
        reason: g.reason,
        people: g.people,
        canRetry,
        retryFrom: from && from > now ? from.toISOString() : null,
      };
    })
    .sort((a, b) => b.people - a.people || a.reason.localeCompare(b.reason));
}

/** Cost per reply or per click; null while there is none. */
export const costPer = (usd: number, count: number | null): number | null =>
  count ? Math.round((usd / count) * 10_000) / 10_000 : null;
