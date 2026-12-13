import { Injectable, Logger } from '@nestjs/common';
import { SenderClient, redact } from '../sender/sender.client';
import { MarketingContactsRepository } from './marketing-contacts.repository';
import { decideSync, isBackedOff } from './marketing-payload';
import { MarketingSyncQueue } from './marketing-sync.queue';
import { captureSyncError } from './marketing-sync.service';

/**
 * The push diff: build every user's desired state in one query, compare it
 * with what was last pushed, enqueue a job for each user that differs (new,
 * changed, to unsubscribe, to remove). It talks to Sender not at all; the
 * jobs do, through the limiter.
 *
 * A run row records how many jobs it enqueued (`pushed`) and how many it
 * could not enqueue (`failed`). The first run is the backfill of every user.
 */
@Injectable()
export class MarketingPushService {
  private readonly logger = new Logger(MarketingPushService.name);

  constructor(
    private readonly client: SenderClient,
    private readonly repo: MarketingContactsRepository,
    private readonly queue: MarketingSyncQueue,
  ) {}

  get enabled(): boolean {
    return this.client.enabled;
  }

  async runPush(): Promise<{ queued: number }> {
    if (!this.client.enabled) return { queued: 0 };
    const runId = await this.repo.startRun('push');
    try {
      const rows = await this.repo.loadRows();
      const due = rows
        // A contact past the failure threshold waits for the slow cadence
        // (isBackedOff); it is never dropped.
        .filter((row) => !isBackedOff(row) && decideSync(row).kind !== 'none')
        .map((row) => row.userId);
      const { queued, failed } =
        due.length > 0
          ? await this.queue.enqueueMany(due)
          : { queued: 0, failed: 0 };
      await this.repo.finishRun(runId, {
        status: failed === 0 ? 'ok' : queued > 0 ? 'partial' : 'failed',
        pushed: queued,
        failed,
        error: failed > 0 ? `${failed} job(s) could not be enqueued` : null,
      });
      if (queued > 0) {
        this.logger.log(`Marketing push: ${queued} user(s) queued`);
      }
      return { queued };
    } catch (error) {
      const message = redact(
        error instanceof Error ? error.message : String(error),
        null,
      );
      await this.repo
        .finishRun(runId, {
          status: 'failed',
          pushed: 0,
          failed: 0,
          error: message,
        })
        .catch(() => undefined);
      this.logger.error(`Marketing push run failed: ${message}`);
      captureSyncError(error, null, 'push', message);
      throw error;
    }
  }
}
