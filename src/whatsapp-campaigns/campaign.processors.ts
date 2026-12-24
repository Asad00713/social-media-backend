import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { errName } from '../inbox/contacts/contact-errors';
import { QUEUES } from '../queue/queue.module';
import type { SendJob } from './campaign-run.service';
import { CampaignSenderService } from './campaign-sender.service';
import { CampaignSignalsService } from './campaign-signals.service';

/** Then the next sweep starts a fresh job: other numbers get their turn. */
const RUN_MS = 5 * 60_000;

@Processor(QUEUES.WHATSAPP_CAMPAIGN, { concurrency: 5 })
export class CampaignSendProcessor extends WorkerHost {
  private readonly logger = new Logger(CampaignSendProcessor.name);

  constructor(private readonly sender: CampaignSenderService) {
    super();
  }

  async process(job: Job<SendJob>): Promise<void> {
    const endsAt = Date.now() + RUN_MS;
    try {
      await this.sender.run(
        job.data.channelId,
        // A deploy waits for this job, so it ends between two batches.
        () => Date.now() >= endsAt || Boolean(this.worker.closing),
      );
    } catch (err) {
      this.logger.error(
        `Number ${job.data.channelId} stopped sending (${errName(err)})`,
      );
    }
  }
}

// Longer than a send can stay unwritten (two minutes), or its receipt is lost.
const LATER_MS = [5_000, 15_000, 45_000, 90_000];

@Processor(QUEUES.WHATSAPP_CAMPAIGN_SIGNALS, { concurrency: 5 })
export class CampaignSignalsProcessor extends WorkerHost {
  constructor(
    private readonly signals: CampaignSignalsService,
    @InjectQueue(QUEUES.WHATSAPP_CAMPAIGN_SIGNALS)
    private readonly queue: Queue,
  ) {
    super();
  }

  async process(job: Job<{ payload: unknown; again?: number }>): Promise<void> {
    const again = job.data.again ?? 0;
    let result: 'done' | 'later';
    try {
      result = await this.signals.apply(job.data.payload);
    } catch (err) {
      // The queue keeps the text of an error, and a query's holds phones.
      throw new Error(`Signals not saved (${errName(err)})`);
    }
    if (result === 'done' || again >= LATER_MS.length) return;
    await this.queue.add(
      'webhook',
      { payload: job.data.payload, again: again + 1 },
      {
        delay: LATER_MS[again],
        attempts: 5,
        removeOnComplete: true,
        removeOnFail: 100,
      },
    );
  }
}
