import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { AiController } from './ai.controller';
import { AiModule } from './ai.module';
import { InboxAiService } from './inbox-ai.service';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { BrandVoiceService } from '../brand-voice/brand-voice.service';
import { BillingModule } from '../billing/billing.module';
import { PlanFeatureGuard } from '../billing/plan/plan-feature.guard';
import { SubscriptionLookupService } from '../billing/services/subscription-lookup.service';

/**
 * Stands in for BillingModule, which pulls in Stripe, notifications, channels
 * and BullMQ and so needs Redis before it can construct anything. It exports
 * exactly what AiModule takes from the real one: the plan guard on the
 * transcribe route and the lookup that guard needs. If AiModule stopped
 * importing BillingModule, this override would replace nothing and the guard
 * could not be built, which is the failure this spec exists to catch.
 */
@Module({
  providers: [
    PlanFeatureGuard,
    { provide: SubscriptionLookupService, useValue: {} },
  ],
  exports: [PlanFeatureGuard, SubscriptionLookupService],
})
class BillingModuleStub {}

// D4: DI proof without Redis. AiModule has no queue providers; only the DB
// pool and BillingModule are replaced by stubs.
describe('AiModule wiring', () => {
  it('resolves the controller and InboxAiService with the DRIZZLE token', async () => {
    const db = {};
    const moduleRef = await Test.createTestingModule({
      // Both are global app infrastructure, registered once by AppModule.
      // AiTokenService emits `ai.credits.charged` through EventEmitter2.
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        EventEmitterModule.forRoot(),
        AiModule,
      ],
    })
      .overrideModule(BillingModule)
      .useModule(BillingModuleStub)
      .overrideProvider(DRIZZLE)
      .useValue(db)
      .compile();
    expect(moduleRef.get(AiController)).toBeInstanceOf(AiController);
    const svc = moduleRef.get(InboxAiService);
    expect(svc).toBeInstanceOf(InboxAiService);
    expect((svc as unknown as { db: unknown }).db).toBe(db);
    expect((svc as unknown as { brandVoice: unknown }).brandVoice).toBe(
      moduleRef.get(BrandVoiceService, { strict: false }),
    );
    await moduleRef.close();
  });
});
