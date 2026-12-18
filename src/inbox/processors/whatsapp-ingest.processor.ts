import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { QUEUES } from '../../queue/queue.module';
import { WhatsAppIngestService } from '../services/whatsapp-ingest.service';
import { WhatsAppEchoIngestService } from '../services/whatsapp-echo-ingest.service';
import { WhatsAppContactsIngestService } from '../services/whatsapp-contacts-ingest.service';
import { WhatsAppHistoryIngestService } from '../services/whatsapp-history-ingest.service';
import { WhatsAppAccountUpdateService } from '../../channels/services/whatsapp-account-update.service';
import { WHATSAPP_INGEST_JOB } from '../../channels/services/whatsapp-coexistence-webhook.util';

@Processor(QUEUES.WHATSAPP_INGEST)
export class WhatsAppIngestProcessor extends WorkerHost {
  private readonly logger = new Logger(WhatsAppIngestProcessor.name);

  constructor(
    private readonly ingest: WhatsAppIngestService,
    private readonly contactsIngest: WhatsAppContactsIngestService,
    private readonly echoIngest: WhatsAppEchoIngestService,
    private readonly historyIngest: WhatsAppHistoryIngestService,
    private readonly accountUpdates: WhatsAppAccountUpdateService,
  ) {
    super();
  }

  /**
   * One job per change, named for its field (WHATSAPP_INGEST_JOB). Each
   * coexistence field adds one case here; an unknown name is logged and
   * completes, so a job from a newer deploy never retries forever on an
   * older worker.
   */
  async process(job: Job<{ payload: unknown }>): Promise<{ ok: boolean }> {
    this.logger.debug(`Processing WhatsApp job ${job.id} (${job.name})`);
    switch (job.name) {
      case WHATSAPP_INGEST_JOB.messages:
        await this.ingest.ingest(job.data.payload);
        return { ok: true };
      case WHATSAPP_INGEST_JOB.smb_message_echoes:
        await this.echoIngest.ingest(job.data.payload);
        return { ok: true };
      case WHATSAPP_INGEST_JOB.history:
        // Every write is idempotent, so the job's retries are safe.
        await this.historyIngest.ingest(job.data.payload);
        return { ok: true };
      case WHATSAPP_INGEST_JOB.smb_app_state_sync:
        await this.contactsIngest.ingest(job.data.payload);
        return { ok: true };
      case WHATSAPP_INGEST_JOB.account_update:
        // A connection change: a retry re-marks an expired channel, a no-op.
        await this.accountUpdates.apply(job.data.payload);
        return { ok: true };
      default:
        this.logger.warn(
          `Unknown WhatsApp ingest job name "${job.name}" (job ${job.id}); skipped`,
        );
        return { ok: true };
    }
  }
}
