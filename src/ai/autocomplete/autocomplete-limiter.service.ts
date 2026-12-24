import { Inject, Injectable, Logger } from '@nestjs/common';
import { REDIS_CLIENT } from '../../channels/analytics/redis-client.provider';

/** Suggestions per user per clock hour (owner: free, but limited). */
export const AUTOCOMPLETE_HOURLY_LIMIT = 60;
const HOUR_MS = 60 * 60 * 1000;
/** A little past the hour, so a bucket never expires while still in use. */
const BUCKET_TTL_SECONDS = 60 * 60 + 60;

/** The ioredis methods used here (same typed-interface pattern as TikTokQuotaService). */
export interface AutocompleteLimiterRedis {
  get(key: string): Promise<string | null>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
}

/**
 * The per-user cap on suggestions: a fixed one-hour window in Redis, shared
 * by every web process. Over the cap the caller answers '' — a suggestion
 * just does not appear; there is never an error to show.
 *
 * Fails CLOSED: with Redis unreachable no suggestion is made. A suggestion
 * is a nicety that costs a model call, unlike a paid feature a customer
 * would lose (PlanFeatureGuard's reason for failing open).
 */
@Injectable()
export class AutocompleteLimiter {
  private readonly logger = new Logger(AutocompleteLimiter.name);

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: AutocompleteLimiterRedis,
  ) {}

  /** True when the user has no suggestions left this hour. Reads only. */
  async exhausted(userId: string, now = Date.now()): Promise<boolean> {
    try {
      const used = Number((await this.redis.get(keyOf(userId, now))) ?? 0);
      return used >= AUTOCOMPLETE_HOURLY_LIMIT;
    } catch (err) {
      this.logger.warn(`Autocomplete limit read failed: ${errorName(err)}`);
      return true;
    }
  }

  /** Spends one suggestion; false when that went over the cap. */
  async consume(userId: string, now = Date.now()): Promise<boolean> {
    const key = keyOf(userId, now);
    try {
      const count = await this.redis.incr(key);
      if (count === 1) await this.redis.expire(key, BUCKET_TTL_SECONDS);
      return count <= AUTOCOMPLETE_HOURLY_LIMIT;
    } catch (err) {
      this.logger.warn(`Autocomplete limit write failed: ${errorName(err)}`);
      return false;
    }
  }
}

export function keyOf(userId: string, now: number): string {
  return `ai:autocomplete:${userId}:${Math.floor(now / HOUR_MS)}`;
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown';
}
