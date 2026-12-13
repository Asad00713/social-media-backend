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
  async function compile(env: Record<string, string | undefined>) {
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
        {
          provide: ConfigService,
          useValue: { get: (key: string) => env[key] },
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(allow)
      .overrideGuard(SuperAdminGuard)
      .useValue(allow)
      .compile();
  }

  const ON = { SENDER_API_TOKEN: 'tok', MARKETING_SYNC_ENABLED: 'true' };

  it('resolves everything; token + MARKETING_SYNC_ENABLED=true turn the client on', async () => {
    const mod = await compile(ON);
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
    const off = async (env: Record<string, string | undefined>) =>
      (await compile(env)).get(SenderClient).enabled;
    expect(await off({ ...ON, SENDER_API_TOKEN: undefined })).toBe(false);
    expect(await off({ ...ON, SENDER_API_TOKEN: '   ' })).toBe(false);
  });

  /**
   * The local .env files hold the production token. The token alone must
   * not switch the sync on, or a local `start:dev` would push the stale local
   * database into the production audience. Only production sets the flag.
   */
  it.each([[undefined], [''], ['false'], ['1'], ['yes']])(
    'the token without MARKETING_SYNC_ENABLED=true (got %p) = disabled mode',
    async (flag) => {
      const mod = await compile({ ...ON, MARKETING_SYNC_ENABLED: flag });
      expect(mod.get(SenderClient).enabled).toBe(false);
    },
  );

  it('the flag is read case- and space-insensitively', async () => {
    const mod = await compile({ ...ON, MARKETING_SYNC_ENABLED: ' TRUE ' });
    expect(mod.get(SenderClient).enabled).toBe(true);
  });
});
