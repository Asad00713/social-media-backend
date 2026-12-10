import { Test } from '@nestjs/testing';
import { DRIZZLE } from '../../../drizzle/drizzle.module';
import { AppLinks } from '../../../email/links/app-links';
import { NotificationEmitterService } from '../../../notifications/notification-emitter.service';
import { NotifyService } from '../../../notifications/notify.service';
import { RecipientsService } from '../../../notifications/recipients.service';
import { AnalyticsEventEmitter } from '../../../realtime/analytics-event-emitter.service';
import { ApprovalPolicyService } from './approval-policy.service';
import { ComposerSchedulingService } from './composer-scheduling.service';
import { DraftApprovalService } from './draft-approval.service';

/**
 * Nest resolves constructor parameters by type at runtime, and a parameter
 * nothing provides is a container error at boot — not a compile error. Both
 * of this service's last two parameters are optional in the TYPE only, so
 * TypeScript is happy either way and the build stays green while the real
 * app fails to start, or quietly runs with the dependency undefined.
 *
 * This pins that both are actually injected. It builds the service through
 * the container with every dependency stubbed, which is the cheap half of
 * what booting ComposerModule would prove.
 */
describe('DraftApprovalService dependency injection', () => {
  it('receives the scheduling service, the approval policy and the live channel', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        DraftApprovalService,
        { provide: DRIZZLE, useValue: {} },
        { provide: NotificationEmitterService, useValue: {} },
        { provide: NotifyService, useValue: {} },
        { provide: RecipientsService, useValue: {} },
        { provide: AppLinks, useValue: {} },
        { provide: ApprovalPolicyService, useValue: { marker: 'policy' } },
        {
          provide: ComposerSchedulingService,
          useValue: { marker: 'scheduling' },
        },
        { provide: AnalyticsEventEmitter, useValue: { marker: 'realtime' } },
      ],
    }).compile();

    const service = moduleRef.get(DraftApprovalService);
    // Read through the private fields on purpose: the whole point is which
    // constructor parameter each provider landed on, and swapping two
    // same-shaped optional parameters is exactly the mistake that compiles.
    const injected = service as unknown as {
      approvalPolicy?: { marker?: string };
      scheduling?: { marker?: string };
      realtime?: { marker?: string };
    };
    expect(injected.approvalPolicy?.marker).toBe('policy');
    expect(injected.scheduling?.marker).toBe('scheduling');
    expect(injected.realtime?.marker).toBe('realtime');
  });
});
