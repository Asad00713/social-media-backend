import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { QUEUES } from '../../queue/queue.module';
import { WhatsAppHistoryIngestService } from '../services/whatsapp-history-ingest.service';
import { WHATSAPP_INGEST_JOB } from '../../channels/services/whatsapp-coexistence-webhook.util';

/**
 * The WhatsApp Business app history import, on a queue of its own. One chunk
 * is thousands of rows plus serial media downloads; on the shared ingest
 * queue (concurrency 1) it held up every tenant's live messages and echoes
 * behind it.
 */
@Processor(QUEUES.WHATSAPP_HISTORY)
export class WhatsAppHistoryProcessor extends WorkerHost {
  private readonly logger = new Logger(WhatsAppHistoryProcessor.name);

  constructor(private readonly historyIngest: WhatsAppHistoryIngestService) {
    super();
  }

  /**
   * Every write is idempotent, so the job's retries are safe. An unknown name
   * is logged and completes, so a job from a newer deploy never retries
   * forever on an older worker.
   */
  async process(job: Job<{ payload: unknown }>): Promise<{ ok: boolean }> {
    this.logger.debug(`Processing WhatsApp job ${job.id} (${job.name})`);
    if (job.name === WHATSAPP_INGEST_JOB.history) {
      await this.historyIngest.ingest(job.data.payload);
      return { ok: true };
    }
    this.logger.warn(
      `Unknown WhatsApp history job name "${job.name}" (job ${job.id}); skipped`,
    );
    return { ok: true };
  }
}
