/**
 * Pure readers for Meta's messaging-health words (quality rating, messaging-limit
 * tier). No I/O: the controller/service fetches, this only translates.
 */

export type QualityLevel = 'high' | 'medium' | 'low' | 'unknown';

export interface MessagingLimit {
  /** Meta's tier string, verbatim (`TIER_2K`). */
  tier: string;
  /** Business-initiated conversations per rolling 24 h; null when not a number. */
  perDay: number | null;
  isUnlimited: boolean;
  /** False only for `TIER_NOT_SET` (no limit has been assigned yet). */
  isSet: boolean;
}

const PER_DAY_BY_TIER: Record<string, number> = {
  TIER_50: 50,
  TIER_250: 250,
  TIER_2K: 2000,
  TIER_10K: 10000,
  TIER_100K: 100000,
};

/** GREEN → high, YELLOW → medium, RED → low; `NA`, `UNKNOWN`, anything else → unknown. */
export function qualityLevelOf(rating: string | null): QualityLevel {
  switch (rating) {
    case 'GREEN':
      return 'high';
    case 'YELLOW':
      return 'medium';
    case 'RED':
      return 'low';
    default:
      return 'unknown';
  }
}

/**
 * Meta's tier string as a limit. An unknown tier keeps its name with no number
 * (Meta can add tiers; we must not invent a figure for one we do not know).
 */
export function limitOf(tier: string | null): MessagingLimit | null {
  if (tier === null) return null;
  if (tier === 'TIER_UNLIMITED') {
    return { tier, perDay: null, isUnlimited: true, isSet: true };
  }
  if (tier === 'TIER_NOT_SET') {
    return { tier, perDay: null, isUnlimited: false, isSet: false };
  }
  return {
    tier,
    perDay: PER_DAY_BY_TIER[tier] ?? null,
    isUnlimited: false,
    isSet: true,
  };
}
