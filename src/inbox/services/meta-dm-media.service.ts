import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import { db } from '../../drizzle/db';
import { inboxItems } from '../../drizzle/schema';
import { QUEUES } from '../../queue/queue.module';
import {
  CloudflareR2Service,
  type R2MediaKind,
} from '../../media/cloudflare-r2.service';

/** A Messenger / Instagram DM attachment as `upsertDm` stores it. */
export interface MetaDmAttachment {
  kind: 'image' | 'video' | 'audio' | 'file';
  url: string;
  contentType?: string;
  thumbnailUrl?: string;
  name?: string | null;
  size?: number | null;
}

export interface MetaMediaRehostJob {
  itemId: string;
  /**
   * How many times a job found the row rewritten under it and queued this
   * one afresh (absent on the first). Capped by META_MEDIA_MAX_REENQUEUES.
   */
  reenqueue?: number;
}

export const META_MEDIA_REHOST_JOB = 'rehost';

/** Fresh jobs one message may get after its row changed mid-rehost. */
export const META_MEDIA_MAX_REENQUEUES = 2;

/**
 * BullMQ options of the rehost job for `itemId`. One pending job per message
 * (a webhook and a poll landing together must not download the same files
 * twice); a re-enqueue gets its own id, since the job that queues it still
 * holds the plain one. BullMQ refuses ':' in a custom id.
 */
export function metaMediaRehostJobOptions(itemId: string, reenqueue = 0) {
  return {
    jobId: `meta-dm-media-${itemId}${reenqueue > 0 ? `-r${reenqueue}` : ''}`,
    attempts: 3,
    // 1 min, then 2: a short CDN outage must not leave a file on Meta's
    // expiring URL for good.
    backoff: { type: 'exponential' as const, delay: 60_000 },
    // Removed once done, so a later enqueue for the same message is not
    // swallowed by a finished job that still holds its id.
    removeOnComplete: true,
    removeOnFail: 1000,
  };
}

/** Meta's webhook attachment types that carry a file we can keep. */
const KEPT_TYPES: ReadonlySet<string> = new Set([
  'image',
  'video',
  'audio',
  'file',
]);

/** Every R2 kind an inbox DM attachment can live under. */
const INBOX_R2_KINDS: readonly R2MediaKind[] = [
  'image',
  'voice',
  'audio',
  'video',
  'file',
];

/**
 * The attachments of a Messenger / Instagram webhook `message`. Stickers,
 * shares, story mentions, templates and fallbacks are links or decorations,
 * not files, so they are dropped. Messenger sends a sticker (the thumbs-up
 * included) as an `image` carrying `sticker_id`, so that is dropped too.
 * The webhook carries no content type or size: the rehost job fills those
 * from the bytes it actually downloads.
 */
export function metaWebhookAttachments(message: unknown): MetaDmAttachment[] {
  const raw = (message as { attachments?: unknown } | null)?.attachments;
  if (!Array.isArray(raw)) return [];
  const out: MetaDmAttachment[] = [];
  for (const a of raw) {
    const type = (a as { type?: unknown } | null)?.type;
    const payload = (a as { payload?: Record<string, unknown> } | null)
      ?.payload;
    if (typeof type !== 'string' || !KEPT_TYPES.has(type)) continue;
    if (payload?.sticker_id !== undefined) continue;
    const url = payload?.url;
    if (typeof url !== 'string' || url === '') continue;
    out.push({
      kind: type as MetaDmAttachment['kind'],
      url,
      name: typeof payload?.name === 'string' ? payload.name : null,
      size: null,
    });
  }
  return out;
}

/**
 * The inbox R2 kind whose folder holds `url` (an upload through our inbox
 * presign, of this workspace), or null when it is not one of ours.
 */
export function inboxR2KindOf(
  r2: CloudflareR2Service,
  url: string,
  workspaceId: string,
): R2MediaKind | null {
  return (
    INBOX_R2_KINDS.find((k) => r2.isOwnPublicUrl(url, k, workspaceId)) ?? null
  );
}

/** True when `url` is already one of our own R2 inbox objects. */
export function isOnOurR2(
  r2: CloudflareR2Service,
  url: string,
  workspaceId: string,
): boolean {
  return inboxR2KindOf(r2, url, workspaceId) !== null;
}

/**
 * Keeps Messenger / Instagram DM files. Meta's CDN URLs expire within days,
 * so each message is stored at once with Meta's URL (the webhook must answer
 * fast) and a job copies the files to R2 afterwards.
 */
@Injectable()
export class MetaDmMediaService {
  private readonly logger = new Logger(MetaDmMediaService.name);

  constructor(
    @InjectQueue(QUEUES.META_DM_MEDIA) private readonly queue: Queue,
    private readonly r2: CloudflareR2Service,
  ) {}

  /**
   * Upsert one DM through `upsert`, then queue its files for rehosting.
   *
   * A row that already holds attachments keeps them: `upsertDm` merges the
   * new metadata over the old, so passing Meta's URLs again would undo a
   * finished rehost, or replace our own sent file (with its name and size)
   * by its echo. Instagram polling re-reads the last 20 messages of every
   * changed thread, and webhooks and polling both deliver the same message,
   * so that re-upsert is the common case, not the rare one.
   */
  async upsertKeepingMedia<
    A extends { url: string },
    T extends { id: string } | null,
  >(
    ref: { workspaceId: string; channelId: number; platformItemId: string },
    attachments: A[] | undefined,
    upsert: (attachments: A[] | undefined) => Promise<T>,
  ): Promise<T> {
    if (!attachments || attachments.length === 0) return upsert(undefined);

    const existing = await db.query.inboxItems.findFirst({
      where: and(
        eq(inboxItems.channelId, ref.channelId),
        eq(inboxItems.platformItemId, ref.platformItemId),
      ),
      columns: { id: true, metadata: true },
    });
    const stored = (existing?.metadata as { attachments?: unknown } | null)
      ?.attachments;
    if (Array.isArray(stored) && stored.length > 0) return upsert(undefined);

    const row = await upsert(attachments);
    // upsertDm returns only a new row; an existing one that just gained its
    // files is known from the read above.
    const itemId = row?.id ?? existing?.id;
    if (itemId && this.needsRehost(attachments, ref.workspaceId)) {
      await this.enqueue(itemId);
    }
    return row;
  }

  private needsRehost(
    attachments: Array<{ url: string }>,
    workspaceId: string,
  ): boolean {
    return attachments.some((a) => !isOnOurR2(this.r2, a.url, workspaceId));
  }

  private async enqueue(itemId: string): Promise<void> {
    try {
      await this.queue.add(
        META_MEDIA_REHOST_JOB,
        { itemId } satisfies MetaMediaRehostJob,
        metaMediaRehostJobOptions(itemId),
      );
    } catch (err) {
      // The message is stored either way; it just keeps Meta's URL.
      this.logger.warn(
        `Meta DM media rehost not queued for item ${itemId}: ${(err as Error).message}`,
      );
    }
  }
}
