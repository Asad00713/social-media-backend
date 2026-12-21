import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { BadRequestException, Logger } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { and, eq, sql } from 'drizzle-orm';
import {
  fetchPublicMedia,
  isPrivateAddressRefusal,
  UnsafeMediaUrlError,
} from '../../common/net/public-fetch';
import { db } from '../../drizzle/db';
import { inboxItems } from '../../drizzle/schema';
import {
  CloudflareR2Service,
  type R2MediaKind,
} from '../../media/cloudflare-r2.service';
import { QUEUES } from '../../queue/queue.module';
import {
  isOnOurR2,
  META_MEDIA_MAX_REENQUEUES,
  META_MEDIA_REHOST_JOB,
  metaMediaRehostJobOptions,
  type MetaMediaRehostJob,
} from '../services/meta-dm-media.service';

/** The same cap as an inbox file upload: bigger files keep Meta's URL. */
export const META_MEDIA_MAX_BYTES = 25 * 1024 * 1024;

interface StoredAttachment {
  kind?: string;
  url?: string;
  contentType?: string | null;
  name?: string | null;
  size?: number | null;
  [key: string]: unknown;
}

/** The R2 kind a DM attachment kind is filed under (audio shares voice's). */
function r2KindOf(kind: string | undefined): R2MediaKind {
  if (kind === 'image' || kind === 'video' || kind === 'file') return kind;
  if (kind === 'audio' || kind === 'voice') return 'voice';
  return 'file';
}

/** A failure no retry can fix: the URL is refused or the file is too big. */
function isPermanent(err: unknown): boolean {
  return err instanceof UnsafeMediaUrlError || isPrivateAddressRefusal(err);
}

/** The URL's last path segment, only to give the R2 key an extension. */
function fileNameOf(url: string): string {
  try {
    const tail = new URL(url).pathname.split('/').pop() ?? '';
    return decodeURIComponent(tail) || 'meta-attachment';
  } catch {
    return 'meta-attachment';
  }
}

/**
 * Copies a Messenger / Instagram DM's files from Meta's CDN, whose URLs
 * expire, to R2. Three attempts; after the last, a file that still cannot be
 * fetched (an expired URL answers 403/404) stays on Meta's URL with a warning
 * rather than failing the job forever. Files already on R2 are skipped, so a
 * rerun is a no-op.
 */
@Processor(QUEUES.META_DM_MEDIA)
export class MetaMediaRehostProcessor extends WorkerHost {
  private readonly logger = new Logger(MetaMediaRehostProcessor.name);

  constructor(
    private readonly r2: CloudflareR2Service,
    @InjectQueue(QUEUES.META_DM_MEDIA) private readonly queue: Queue,
  ) {
    super();
  }

  async process(job: Job<MetaMediaRehostJob>): Promise<{ rehosted: number }> {
    const { itemId } = job.data;
    const row = await db.query.inboxItems.findFirst({
      where: eq(inboxItems.id, itemId),
      columns: { id: true, workspaceId: true, metadata: true },
    });
    const original = (row?.metadata as { attachments?: unknown } | null)
      ?.attachments;
    if (!row || !Array.isArray(original) || original.length === 0) {
      return { rehosted: 0 };
    }

    const isLastAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    const next = (original as StoredAttachment[]).map((a) => ({ ...a }));
    let rehosted = 0;
    let retryable: Error | null = null;

    for (let i = 0; i < next.length; i++) {
      const a = next[i];
      if (typeof a.url !== 'string' || a.url === '') continue;
      if (isOnOurR2(this.r2, a.url, row.workspaceId)) continue;
      try {
        const copy = await this.copyToR2(a, row.workspaceId);
        next[i] = { ...a, ...copy };
        rehosted++;
      } catch (err) {
        const reason = (err as Error).message;
        if (isPermanent(err) || isLastAttempt) {
          this.logger.warn(
            `Meta DM item ${itemId} attachment ${i} keeps Meta's URL: ${reason}`,
          );
        } else {
          retryable ??= err as Error;
        }
      }
    }

    if (rehosted > 0 && !(await this.patch(itemId, original, next))) {
      // A fresh job now covers the files that failed here too.
      if (await this.requeueIfStillOnMeta(job.data)) return { rehosted: 0 };
    }
    // Thrown after the patch, so a retry only repeats the files that failed.
    if (retryable) throw retryable;
    return { rehosted };
  }

  /**
   * The row changed while this job ran (a webhook and the Instagram poll
   * both stored the message, the second with Meta's URLs again), so our
   * copies were not kept. A second enqueue made then was deduped against this
   * running job, so unless one is queued now the files stay on Meta's
   * expiring URLs. At most META_MEDIA_MAX_REENQUEUES times per message.
   * Returns whether a job was queued.
   */
  private async requeueIfStillOnMeta(
    data: MetaMediaRehostJob,
  ): Promise<boolean> {
    const { itemId } = data;
    const row = await db.query.inboxItems.findFirst({
      where: eq(inboxItems.id, itemId),
      columns: { id: true, workspaceId: true, metadata: true },
    });
    const now = (row?.metadata as { attachments?: unknown } | null)
      ?.attachments;
    if (!row || !Array.isArray(now)) return false;
    const stillOnMeta = (now as StoredAttachment[]).some(
      (a) =>
        typeof a.url === 'string' &&
        a.url !== '' &&
        !isOnOurR2(this.r2, a.url, row.workspaceId),
    );
    if (!stillOnMeta) return false;

    const reenqueue = (data.reenqueue ?? 0) + 1;
    if (reenqueue > META_MEDIA_MAX_REENQUEUES) {
      this.logger.warn(
        `Meta DM item ${itemId} kept changing while rehosting; its files stay on Meta's URLs`,
      );
      return false;
    }
    await this.queue.add(
      META_MEDIA_REHOST_JOB,
      { itemId, reenqueue } satisfies MetaMediaRehostJob,
      metaMediaRehostJobOptions(itemId, reenqueue),
    );
    return true;
  }

  private async copyToR2(
    a: StoredAttachment,
    workspaceId: string,
  ): Promise<{ url: string; contentType: string; size: number }> {
    const res = await fetchPublicMedia(a.url as string, {
      maxBytes: META_MEDIA_MAX_BYTES,
      httpsOnly: true,
    });
    if (!res.ok) {
      throw new Error(`Meta CDN answered ${res.status}`);
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    const contentType =
      (res.headers.get('content-type') ?? '').split(';')[0].trim() ||
      'application/octet-stream';
    const filename = a.name ?? fileNameOf(a.url as string);

    const kind = r2KindOf(a.kind);
    let publicUrl: string;
    try {
      ({ publicUrl } = await this.r2.uploadBuffer({
        kind,
        workspaceId,
        buffer,
        contentType,
        filename,
      }));
    } catch (err) {
      // A type or size the media kind refuses (an IG video in 3gpp, a 15 MB
      // photo) is still a file worth keeping: file it under `file`, whose
      // only limit is the 25 MB the download already enforced.
      if (!(err instanceof BadRequestException) || kind === 'file') throw err;
      ({ publicUrl } = await this.r2.uploadBuffer({
        kind: 'file',
        workspaceId,
        buffer,
        contentType,
        filename,
      }));
    }
    return { url: publicUrl, contentType, size: buffer.length };
  }

  /**
   * Swap in the R2 copies only if the attachments are still the ones this
   * job read. A send or re-ingest that wrote them meanwhile wins: its copy
   * is at least as current as ours. Returns whether the row was patched.
   */
  private async patch(
    itemId: string,
    original: unknown[],
    next: StoredAttachment[],
  ): Promise<boolean> {
    const updated = await db
      .update(inboxItems)
      .set({
        metadata: sql`jsonb_set(coalesce(${inboxItems.metadata}, '{}'::jsonb), '{attachments}', ${JSON.stringify(next)}::jsonb)`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(inboxItems.id, itemId),
          sql`${inboxItems.metadata}->'attachments' = ${JSON.stringify(original)}::jsonb`,
        ),
      )
      .returning({ id: inboxItems.id });
    if (updated.length === 0) {
      this.logger.debug(
        `Meta DM item ${itemId} changed while rehosting; its newer attachments are kept`,
      );
      return false;
    }
    return true;
  }
}
