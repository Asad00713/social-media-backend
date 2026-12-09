import { readFileSync } from 'fs';
import { join } from 'path';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { AppLinks } from '../email/links/app-links';
import { NotificationEmitterService } from '../notifications/notification-emitter.service';
import { NotifyService } from '../notifications/notify.service';
import { RecipientsService } from '../notifications/recipients.service';
import { AiUsageAlertsService } from './ai-usage-alerts.service';
import { AI_CREDITS_CHARGED } from './charge-events';

/**
 * The meters EMIT and the alerts LISTEN, so nothing at compile time or in a
 * unit test notices if the listener is never registered: credits are charged,
 * the event goes nowhere, and nobody is ever told they are at 80%. These
 * tests are what notice.
 */
describe('the AI-credit alert wiring', () => {
  it("a real EventEmitter2 delivers the meters' event to the alerts", async () => {
    // Through the actual @OnEvent decorator and the actual event name — a
    // renamed constant or a dropped decorator fails here.
    const moduleRef = await Test.createTestingModule({
      imports: [EventEmitterModule.forRoot()],
      providers: [
        AiUsageAlertsService,
        { provide: DRIZZLE, useValue: {} },
        { provide: NotifyService, useValue: {} },
        { provide: NotificationEmitterService, useValue: {} },
        { provide: RecipientsService, useValue: {} },
        { provide: AppLinks, useValue: {} },
      ],
    }).compile();
    await moduleRef.init();

    const alerts = moduleRef.get(AiUsageAlertsService);
    const afterCharge = jest
      .spyOn(alerts, 'afterCharge')
      .mockResolvedValue(undefined);
    const payload = {
      workspaceId: 'ws-1',
      counters: {},
      chargedAt: new Date(),
    };

    moduleRef.get(EventEmitter2).emit(AI_CREDITS_CHARGED, payload);

    // `{ async: true }` runs the listener on a later tick — on purpose: the
    // charge must not wait for a bell or an email. So it has NOT run yet...
    expect(afterCharge).not.toHaveBeenCalled();
    // ...and it has once the queue drains.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(afterCharge).toHaveBeenCalledWith('ws-1', {}, payload.chargedAt);
    await moduleRef.close();
  });

  describe('AppModule', () => {
    // Booting AppModule needs a live DB and Redis, so read its source — the
    // same remedy as cron-providers.spec.ts and maestro-di.spec.ts.
    const src = readFileSync(join(__dirname, '..', 'app.module.ts'), 'utf8');
    const imports = src.slice(src.indexOf('imports: ['));

    it('registers the event bus', () => {
      expect(imports).toMatch(/EventEmitterModule\.forRoot\(/);
    });

    it('imports AiUsageModule, so the listener exists at all', () => {
      expect(imports).toMatch(/\bAiUsageModule\b/);
    });
  });
});
