import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { QUEUES } from '../../queue/queue.module';
import type { CoexistenceSyncJobData } from './coexistence-sync.job';
import {
  CoexistenceSyncService,
  type CoexistenceSyncOutcome,
} from './coexistence-sync.service';

/** Runs the one-time contacts + history request for a freshly onboarded number. */
@Processor(QUEUES.WHATSAPP_COEXISTENCE)
export class CoexistenceSyncProcessor extends WorkerHost {
  constructor(private readonly sync: CoexistenceSyncService) {
    super();
  }

  async process(
    job: Job<CoexistenceSyncJobData>,
  ): Promise<CoexistenceSyncOutcome | null> {
    return this.sync.run(job.data, {
      isFinalAttempt: job.attemptsMade + 1 >= (job.opts.attempts ?? 1),
    });
  }
}
