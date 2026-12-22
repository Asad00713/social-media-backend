import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { REDIS_CLIENT } from '../../channels/analytics/redis-client.provider';
import { liveChannelSql } from '../../channels/lib/live-channel';
import { ChannelService } from '../../channels/services/channel.service';
import { FacebookService } from '../../channels/services/facebook.service';
import { InstagramService } from '../../channels/services/instagram.service';
import { processRole, runsCrons } from '../../common/process-role/process-role';
import { db } from '../../drizzle/db';
import { CloudflareR2Service } from '../../media/cloudflare-r2.service';
import { ConversationSyncService } from '../conversations/services/conversation-sync.service';
import {
  AvatarRehostService,
  type AvatarPlatform,
} from './avatar-rehost.service';

/** The Redis calls the backfill makes (ioredis satisfies this). */
export interface AvatarBackfillRedis {
  set(key: string, value: string): Promise<unknown>;
  set(
    key: string,
    value: string,
    mode: 'EX',
    ttlSeconds: number,
    flag: 'NX',
  ): Promise<'OK' | null>;
  del(key: string): Promise<number>;
}

/** Held while a run is in progress, then `done` for good. */
export const AVATAR_BACKFILL_FLAG = 'inbox:avatar-backfill:v1';
/** A crashed instance's claim lapses after this, so a later boot resumes. */
const RUNNING_TTL_SECONDS = 6 * 60 * 60;
/** After boot settles: never on the startup path. */
const START_DELAY_MS = 60_000;
const BATCH_SIZE = 50;
/** About one profile call per second (Meta's per-page rate limit is far above). */
const PROFILE_GAP_MS = 1000;
/** Failing profiles in a row that mean the channel's token or access is gone. */
const MAX_PROFILE_FAILURES_IN_A_ROW = 5;

/**
 * A Meta CDN URL: host `fbcdn.net`, `cdninstagram.com` or `fbsbx.com`, or a
 * subdomain of one. Used as a Postgres `~*` pattern, and agrees with
 * isMetaCdnUrl (the spec checks both).
 */
export const META_CDN_HOST_PATTERN = String.raw`^https?://([^/?#@]*\.)?(fbcdn\.net|cdninstagram\.com|fbsbx\.com)([:/?#]|$)`;
const META_CDN_HOSTS = ['fbcdn.net', 'cdninstagram.com', 'fbsbx.com'];

export function isMetaCdnUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return META_CDN_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

interface Candidate {
  channel_id: number | string;
  author_platform_id: string;
  platform: AvatarPlatform;
  workspace_id: string;
}

interface ChannelState {
  token: string | null;
  stopped: boolean;
  failuresInARow: number;
}

export interface AvatarBackfillTotals {
  authorsSeen: number;
  authorsUpdated: number;
  rowsUpdated: number;
  threadsSynced: number;
  profileFailures: number;
  rehostFailures: number;
  channelsStopped: number;
}

function rowsOf<T>(result: unknown): T[] {
  return (result as { rows?: T[] } | null)?.rows ?? [];
}

/**
 * One-off (per Redis flag): Messenger and Instagram DM authors stored before
 * avatars were rehosted carry Meta's expiring `profile_pic` URL, or none.
 * This fetches each one's profile again, copies the picture to R2, rewrites
 * their rows and refreshes the conversations they appear in.
 *
 * Runs in the background after boot, on a process that runs crons, once ever
 * across every instance. `INBOX_AVATAR_BACKFILL=off` disables it.
 */
@Injectable()
export class AvatarBackfillService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(AvatarBackfillService.name);
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;

  constructor(
    private readonly config: ConfigService,
    private readonly r2: CloudflareR2Service,
    @Inject(REDIS_CLIENT) private readonly redis: AvatarBackfillRedis,
    private readonly channels: ChannelService,
    private readonly facebook: FacebookService,
    private readonly instagram: InstagramService,
    private readonly rehost: AvatarRehostService,
    private readonly sync: ConversationSyncService,
  ) {}

  onApplicationBootstrap(): void {
    const setting = this.config.get<string>('INBOX_AVATAR_BACKFILL');
    if ((setting ?? '').trim().toLowerCase() === 'off') return;
    if (!runsCrons(processRole())) return;
    if (!this.r2.isReady()) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runOnce();
    }, START_DELAY_MS);
    this.timer.unref?.();
  }

  onApplicationShutdown(): void {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** The whole backfill. Null when another instance has it, or it failed. */
  async runOnce(): Promise<AvatarBackfillTotals | null> {
    let claimed: 'OK' | null;
    try {
      claimed = await this.redis.set(
        AVATAR_BACKFILL_FLAG,
        'running',
        'EX',
        RUNNING_TTL_SECONDS,
        'NX',
      );
    } catch (err) {
      this.logger.warn(
        `Avatar backfill not started, Redis unavailable: ${(err as Error).message}`,
      );
      return null;
    }
    if (claimed !== 'OK') return null;

    let totals: AvatarBackfillTotals;
    try {
      totals = await this.backfill();
    } catch (err) {
      this.logger.error(`Avatar backfill failed: ${(err as Error).message}`);
      await this.release();
      return null;
    }

    if (this.stopping) {
      await this.release();
      this.logger.log(
        `Avatar backfill paused by shutdown: ${JSON.stringify(totals)}`,
      );
      return totals;
    }
    try {
      await this.redis.set(AVATAR_BACKFILL_FLAG, 'done');
    } catch (err) {
      this.logger.warn(
        `Avatar backfill done, flag not saved: ${(err as Error).message}`,
      );
    }
    this.logger.log(`Avatar backfill done: ${JSON.stringify(totals)}`);
    return totals;
  }

  private async release(): Promise<void> {
    try {
      await this.redis.del(AVATAR_BACKFILL_FLAG);
    } catch {
      // The claim lapses by its TTL.
    }
  }

  private async backfill(): Promise<AvatarBackfillTotals> {
    const totals: AvatarBackfillTotals = {
      authorsSeen: 0,
      authorsUpdated: 0,
      rowsUpdated: 0,
      threadsSynced: 0,
      profileFailures: 0,
      rehostFailures: 0,
      channelsStopped: 0,
    };
    const channelStates = new Map<number, ChannelState>();
    let cursor = { channelId: 0, authorId: '' };

    while (!this.stopping) {
      const page = await this.candidates(cursor);
      if (page.length === 0) break;
      for (const row of page) {
        if (this.stopping) break;
        cursor = {
          channelId: Number(row.channel_id),
          authorId: row.author_platform_id,
        };
        totals.authorsSeen += 1;
        await this.refreshAuthor(row, channelStates, totals);
      }
    }
    return totals;
  }

  /** The next authors after `cursor` whose avatar is missing or on Meta's CDN. */
  private async candidates(cursor: {
    channelId: number;
    authorId: string;
  }): Promise<Candidate[]> {
    const result = await db.execute(sql`
      SELECT DISTINCT i.channel_id, i.author_platform_id, i.platform, c.workspace_id
        FROM inbox_items i
        JOIN social_media_channels c ON c.id = i.channel_id
       WHERE i.type = 'dm'
         AND i.from_me = false
         AND i.platform IN ('facebook', 'instagram')
         AND i.author_platform_id IS NOT NULL
         AND ${liveChannelSql('c')}
         AND (i.author_avatar_url IS NULL
              OR i.author_avatar_url ~* ${META_CDN_HOST_PATTERN})
         AND (i.channel_id, i.author_platform_id) > (${cursor.channelId}::int, ${cursor.authorId}::text)
       ORDER BY i.channel_id, i.author_platform_id
       LIMIT ${BATCH_SIZE}
    `);
    return rowsOf<Candidate>(result);
  }

  private async refreshAuthor(
    row: Candidate,
    channelStates: Map<number, ChannelState>,
    totals: AvatarBackfillTotals,
  ): Promise<void> {
    const channelId = Number(row.channel_id);
    let state = channelStates.get(channelId);
    if (!state) {
      state = { token: null, stopped: false, failuresInARow: 0 };
      channelStates.set(channelId, state);
      try {
        state.token = await this.channels.getAccessToken(
          channelId,
          row.workspace_id,
        );
      } catch {
        // The error is not logged: it may quote the channel's credentials.
        this.stopChannel(state, channelId, totals, 'access token unavailable');
      }
    }
    if (state.stopped || !state.token) return;

    const authorId = row.author_platform_id;
    const profile =
      row.platform === 'facebook'
        ? await this.facebook.getMessengerUserProfile(authorId, state.token)
        : await this.instagram.getInstagramUserProfile(authorId, state.token);
    await this.sleep(PROFILE_GAP_MS);

    if (!profile) {
      totals.profileFailures += 1;
      state.failuresInARow += 1;
      if (state.failuresInARow >= MAX_PROFILE_FAILURES_IN_A_ROW) {
        this.stopChannel(state, channelId, totals, 'profiles keep failing');
      }
      return;
    }
    state.failuresInARow = 0;

    const url = await this.rehost.rehost({
      platform: row.platform,
      platformUserId: authorId,
      sourceUrl: profile.profilePictureUrl,
    });
    if (!url) {
      totals.rehostFailures += 1;
      return;
    }

    const updated = rowsOf<{ workspace_id: string; thread_key: string | null }>(
      await db.execute(sql`
        UPDATE inbox_items
           SET author_avatar_url = ${url}
         WHERE channel_id = ${channelId}
           AND author_platform_id = ${authorId}
           AND type = 'dm'
           AND from_me = false
        RETURNING workspace_id, thread_key
      `),
    );
    totals.authorsUpdated += 1;
    totals.rowsUpdated += updated.length;

    const threads = new Map<
      string,
      { workspaceId: string; threadKey: string }
    >();
    for (const r of updated) {
      if (!r.thread_key) continue;
      threads.set(`${r.workspace_id}|${r.thread_key}`, {
        workspaceId: r.workspace_id,
        threadKey: r.thread_key,
      });
    }
    for (const { workspaceId, threadKey } of threads.values()) {
      try {
        await this.sync.syncThread(workspaceId, threadKey);
        totals.threadsSynced += 1;
      } catch (err) {
        this.logger.warn(
          `Avatar backfill: conversation sync failed on channel ${channelId}: ${(err as Error).message}`,
        );
      }
    }
  }

  private stopChannel(
    state: ChannelState,
    channelId: number,
    totals: AvatarBackfillTotals,
    reason: string,
  ): void {
    state.stopped = true;
    totals.channelsStopped += 1;
    this.logger.warn(
      `Avatar backfill: skipping the rest of channel ${channelId} (${reason})`,
    );
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
