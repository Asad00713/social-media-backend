import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AdminModule } from '../admin/admin.module';
import { DrizzleModule } from '../drizzle/drizzle.module';
import { QueueModule } from '../queue/queue.module';
import { AdminMarketingSyncController } from './admin-marketing-sync.controller';
import { MarketingEmailsController } from './marketing-emails.controller';
import { MarketingEmailsService } from './marketing-emails.service';
import { MARKETING_CONFIG, marketingConfigFrom } from './marketing.config';
import { SenderSetupService } from './sender/sender-setup.service';
import {
  SENDER_HTTP,
  SenderClient,
  defaultSenderHttp,
} from './sender/sender.client';
import { MarketingContactsRepository } from './sync/marketing-contacts.repository';
import { MarketingPushService } from './sync/marketing-push.service';
import { MarketingReverseService } from './sync/marketing-reverse.service';
import { MarketingSyncProcessor } from './sync/marketing-sync.processor';
import { MarketingSyncQueue } from './sync/marketing-sync.queue';
import { MarketingSyncScheduler } from './sync/marketing-sync.scheduler';
import { MarketingSyncService } from './sync/marketing-sync.service';

/**
 * Automatic user -> Sender.net marketing contact sync
 * (docs/superpowers/specs/2026-12-13-marketing-sender-sync-design.md).
 *
 * Diff-based: a 5-minute cron diffs every user's desired payload against the
 * last pushed hash and queues the differences on MARKETING_SYNC; an hourly
 * cron reads unsubscribes back. No other module calls into this one, and it
 * needs no hooks in them: admin edits, email changes and deletions are all
 * caught by the diff. Without SENDER_API_TOKEN it runs in disabled mode.
 *
 * AdminModule for AdminAuditService (the run endpoint is audited like every
 * other admin mutation); AdminModule does not import this module back.
 */
@Module({
  imports: [ConfigModule, DrizzleModule, QueueModule, AdminModule],
  controllers: [MarketingEmailsController, AdminMarketingSyncController],
  providers: [
    {
      provide: MARKETING_CONFIG,
      inject: [ConfigService],
      useFactory: marketingConfigFrom,
    },
    { provide: SENDER_HTTP, useValue: defaultSenderHttp },
    SenderClient,
    SenderSetupService,
    MarketingContactsRepository,
    MarketingSyncQueue,
    MarketingSyncService,
    MarketingPushService,
    MarketingReverseService,
    MarketingSyncProcessor,
    MarketingSyncScheduler,
    MarketingEmailsService,
  ],
  // Maestro's account tool reads and sets the marketing-email opt-in.
  exports: [MarketingEmailsService],
})
export class MarketingModule {}
