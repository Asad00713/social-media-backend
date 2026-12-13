import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { JobsOptions, Queue } from 'bullmq';
import { QUEUES } from '../../queue/queue.module';

export const MARKETING_JOB = 'sync-user';

export interface MarketingJobData {
  userId: string;
}

/**
 * One job id per user, so a user is never queued twice.
 *
 * `marketing-user-<id>`, not `marketing:user:<id>`: BullMQ 5 accepts a ':'
 * in a custom id only when it splits into exactly three parts (a legacy
 * carve-out) and its source marks the check for "include(':')" in the next
 * major, which would refuse every job here after an upgrade.
 */
export function marketingJobId(userId: string): string {
  return `marketing-user-${userId}`;
}

/**
 * Cron jobs carry a priority; the user's own toggle does not. BullMQ runs
 * jobs WITHOUT a priority before prioritised ones, so a toggle never waits
 * behind the ~28-minute first backfill.
 */
export const BACKFILL_PRIORITY = 10;

const BASE_OPTS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 30_000 },
  // Removed in BOTH outcomes: BullMQ ignores an add whose jobId still exists,
  // and a kept completed job would block the next sync of that user for the
  // whole retention window. The contact row keeps last_error instead.
  removeOnComplete: true,
  removeOnFail: true,
};

const BULK_CHUNK = 500;

@Injectable()
export class MarketingSyncQueue {
  private readonly logger = new Logger(MarketingSyncQueue.name);

  constructor(
    @InjectQueue(QUEUES.MARKETING_SYNC) private readonly queue: Queue,
  ) {}

  /** The push cron's jobs. Never throws: a failed chunk is counted. */
  async enqueueMany(
    userIds: string[],
  ): Promise<{ queued: number; failed: number }> {
    let queued = 0;
    let failed = 0;
    for (let i = 0; i < userIds.length; i += BULK_CHUNK) {
      const chunk = userIds.slice(i, i + BULK_CHUNK);
      try {
        await this.queue.addBulk(
          chunk.map((userId) => ({
            name: MARKETING_JOB,
            data: { userId } satisfies MarketingJobData,
            opts: {
              ...BASE_OPTS,
              jobId: marketingJobId(userId),
              priority: BACKFILL_PRIORITY,
            },
          })),
        );
        queued += chunk.length;
      } catch (error) {
        failed += chunk.length;
        this.logger.error(
          `Could not enqueue ${chunk.length} marketing sync job(s): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return { queued, failed };
  }

  /**
   * The user's own toggle: run as soon as the limiter allows. A WAITING job
   * for the user (a prioritised cron one) is dropped first so this one is not
   * deduplicated behind it. An ACTIVE job cannot be removed; the add is then
   * ignored and the next push run (at most 5 minutes) picks the change up.
   */
  async enqueueNow(userId: string): Promise<void> {
    const jobId = marketingJobId(userId);
    try {
      await this.queue.remove(jobId);
    } catch {
      // Locked (active): fall through; the add below is then a no-op.
    }
    await this.queue.add(MARKETING_JOB, { userId } satisfies MarketingJobData, {
      ...BASE_OPTS,
      jobId,
    });
  }
}
