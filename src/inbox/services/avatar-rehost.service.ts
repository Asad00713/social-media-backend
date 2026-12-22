import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { REDIS_CLIENT } from '../../channels/analytics/redis-client.provider';
import { fetchPublicMedia } from '../../common/net/public-fetch';
import { CloudflareR2Service } from '../../media/cloudflare-r2.service';

/** The Redis calls this service makes (ioredis satisfies this). */
export interface AvatarRehostRedis {
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    mode: 'EX',
    ttlSeconds: number,
  ): Promise<unknown>;
}

export type AvatarPlatform = 'facebook' | 'instagram';

export interface AvatarRehostInput {
  platform: AvatarPlatform;
  /** The PSID / IGSID the picture belongs to. */
  platformUserId: string;
  /** Meta's `profile_pic` URL (expires within days). */
  sourceUrl: string | null | undefined;
}

/** A profile picture is drawn at thumbnail size; 2 MiB is far above that. */
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
/** A picture is downloaded again at most once a day per person. */
export const AVATAR_SUCCESS_TTL_SECONDS = 24 * 60 * 60;
/** A failed download is retried after an hour, not on every message. */
export const AVATAR_FAILURE_TTL_SECONDS = 60 * 60;
/** It sits in front of the message upsert on a cache miss: keep it short. */
const DOWNLOAD_TIMEOUT_MS = 5_000;
/** Stored in the cache for a failure: never a valid URL. */
const FAILED = '';
const IMAGE_TYPES = /^image\/(jpeg|png|webp|gif)$/;

function safeUserId(platformUserId: string): string {
  return platformUserId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 128);
}

/** The R2 key of a person's picture: one per person, overwritten on change. */
export function avatarObjectKey(
  platform: AvatarPlatform,
  platformUserId: string,
): string {
  return `inbox/avatars/${platform}/${safeUserId(platformUserId)}.jpg`;
}

export function avatarCacheKey(
  platform: AvatarPlatform,
  platformUserId: string,
): string {
  return `inbox:avatar:${platform}:${platformUserId}`;
}

/**
 * Copies a Messenger / Instagram customer's profile picture to R2.
 *
 * Meta's `profile_pic` URL is signed and expires within days, so storing it
 * raw leaves an initials avatar where the face was. The copy lives at one
 * stable key per person, and the returned URL carries a hash of the bytes so
 * a changed picture reaches browsers that cached the old one.
 *
 * Best-effort by contract: every failure is logged and answered with null,
 * because this runs inside message ingest.
 */
@Injectable()
export class AvatarRehostService {
  private readonly logger = new Logger(AvatarRehostService.name);

  constructor(
    private readonly r2: CloudflareR2Service,
    @Inject(REDIS_CLIENT) private readonly redis: AvatarRehostRedis,
  ) {}

  async rehost(input: AvatarRehostInput): Promise<string | null> {
    const { platform, platformUserId, sourceUrl } = input;
    if (!sourceUrl || !this.r2.isReady()) return null;
    if (safeUserId(platformUserId) === '') return null;

    const cacheKey = avatarCacheKey(platform, platformUserId);
    const cached = await this.readCache(cacheKey);
    if (cached !== null) return cached === FAILED ? null : cached;

    try {
      const url = await this.copy(platform, platformUserId, sourceUrl);
      await this.writeCache(cacheKey, url, AVATAR_SUCCESS_TTL_SECONDS);
      return url;
    } catch (err) {
      this.logger.warn(
        `Avatar rehost failed for ${platform} user ${platformUserId}: ${(err as Error).message}`,
      );
      await this.writeCache(cacheKey, FAILED, AVATAR_FAILURE_TTL_SECONDS);
      return null;
    }
  }

  private async copy(
    platform: AvatarPlatform,
    platformUserId: string,
    sourceUrl: string,
  ): Promise<string> {
    const res = await fetchPublicMedia(sourceUrl, {
      httpsOnly: true,
      maxBytes: AVATAR_MAX_BYTES,
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`CDN answered ${res.status}`);
    }
    const contentType = (res.headers.get('content-type') ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (!IMAGE_TYPES.test(contentType)) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`not an image (${contentType || 'no content type'})`);
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length === 0) throw new Error('empty body');

    const { publicUrl } = await this.r2.putObject(
      avatarObjectKey(platform, platformUserId),
      buffer,
      contentType,
    );
    const version = createHash('sha1')
      .update(buffer)
      .digest('hex')
      .slice(0, 12);
    return `${publicUrl}?v=${version}`;
  }

  /** The cached answer, or null on a miss or a Redis failure. */
  private async readCache(key: string): Promise<string | null> {
    try {
      return await this.redis.get(key);
    } catch (err) {
      this.logger.warn(`Avatar cache read failed: ${(err as Error).message}`);
      return null;
    }
  }

  private async writeCache(
    key: string,
    value: string,
    ttlSeconds: number,
  ): Promise<void> {
    try {
      await this.redis.set(key, value, 'EX', ttlSeconds);
    } catch (err) {
      this.logger.warn(`Avatar cache write failed: ${(err as Error).message}`);
    }
  }
}
