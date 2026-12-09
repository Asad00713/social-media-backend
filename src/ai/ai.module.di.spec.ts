import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { AiController } from './ai.controller';
import { AiModule } from './ai.module';
import { InboxAiService } from './inbox-ai.service';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { BrandVoiceService } from '../brand-voice/brand-voice.service';

// D4: DI proof without Redis. AiModule has no queue providers; only the DB
// pool is replaced by a stub.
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
