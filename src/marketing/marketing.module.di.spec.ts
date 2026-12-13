import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import type { Provider, Type } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { AdminAuditService } from '../admin/admin-audit.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SuperAdminGuard } from '../auth/guards/super-admin.guard';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { QUEUES } from '../queue/queue.module';
import { MarketingModule } from './marketing.module';
import { AdminMarketingSyncController } from './admin-marketing-sync.controller';
import { MarketingEmailsController } from './marketing-emails.controller';
import { MarketingSyncScheduler } from './sync/marketing-sync.scheduler';
import { MarketingSyncProcessor } from './sync/marketing-sync.processor';
import { SenderClient } from './sender/sender.client';

/**
 * Every provider and controller of MarketingModule resolves (the module's own
 * lists, read from its metadata), with only the outside world faked: the
 * database, the queue, the audit service and the config. Catches a missing
 * provider or a type-only import used as an injection token, which unit
 * specs that `new` the classes by hand never see.
 */
describe('MarketingModule DI', () => {
  async function compile(token: string | undefined) {
    const providers = Reflect.getMetadata(
      'providers',
      MarketingModule,
    ) as Provider[];
    const controllers = Reflect.getMetadata(
      'controllers',
      MarketingModule,
    ) as Type[];
    const allow = { canActivate: () => true };
    return Test.createTestingModule({
      // Global in AppModule.
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100 }])],
      controllers,
      providers: [
        ...providers,
        { provide: DRIZZLE, useValue: {} },
        { provide: getQueueToken(QUEUES.MARKETING_SYNC), useValue: {} },
        { provide: AdminAuditService, useValue: { record: jest.fn() } },
        { provide: ConfigService, useValue: { get: () => token } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(allow)
      .overrideGuard(SuperAdminGuard)
      .useValue(allow)
      .compile();
  }

  it('resolves everything; the token turns the client on', async () => {
    const mod = await compile('tok');
    for (const cls of [
      MarketingEmailsController,
      AdminMarketingSyncController,
      MarketingSyncScheduler,
      MarketingSyncProcessor,
    ]) {
      expect(mod.get(cls)).toBeInstanceOf(cls);
    }
    expect(mod.get(SenderClient).enabled).toBe(true);
  });

  it('no token (or a blank one) = disabled mode', async () => {
    expect((await compile(undefined)).get(SenderClient).enabled).toBe(false);
    expect((await compile('   ')).get(SenderClient).enabled).toBe(false);
  });
});
