import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { QUEUES } from '../../queue/queue.module';
import type { MarketingJobData } from './marketing-sync.queue';
import {
  MarketingSyncService,
  type SyncOutcome,
} from './marketing-sync.service';

/**
 * MARKETING_SYNC worker.
 *
 * Limiter 50 per 60 s: Sender allows 60 requests a minute per account, and
 * the reverse sync and field bootstrap need the rest. Concurrency 1, so a 429
 * wait inside the client (Retry-After) holds the whole queue, which is what
 * an account-wide limit asks for. On a `web` process the QueueRoleGate pauses
 * this worker like every other.
 */
@Processor(QUEUES.MARKETING_SYNC, {
  concurrency: 1,
  limiter: { max: 50, duration: 60_000 },
})
export class MarketingSyncProcessor extends WorkerHost {
  constructor(private readonly sync: MarketingSyncService) {
    super();
  }

  process(job: Job<MarketingJobData>): Promise<SyncOutcome> {
    return this.sync.syncUser(job.data.userId);
  }
}
