import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { MarketingPushService } from './marketing-push.service';
import { MarketingReverseService } from './marketing-reverse.service';

/**
 * The two marketing crons. Both are NAMED: CronLockBootstrap wraps every
 * registered cron in the Redis single-run lock (one process per tick), and
 * CronRoleGate stops them on a `web` process. Nothing to add here for either.
 * In disabled mode (no SENDER_API_TOKEN) both services return at once.
 */
@Injectable()
export class MarketingSyncScheduler {
  private readonly logger = new Logger(MarketingSyncScheduler.name);

  constructor(
    private readonly pushService: MarketingPushService,
    private readonly reverseService: MarketingReverseService,
  ) {}

  @Cron('*/5 * * * *', { name: 'marketingSyncPush' })
  async push(): Promise<void> {
    try {
      await this.pushService.runPush();
    } catch {
      // Already logged, recorded on the run row and sent to Sentry; the next
      // tick retries.
    }
  }

  // Minute 23, away from the top of the hour where most crons pile up.
  @Cron('23 * * * *', { name: 'marketingSyncReverse' })
  async reverse(): Promise<void> {
    await this.reverseService.runReverse();
  }
}
