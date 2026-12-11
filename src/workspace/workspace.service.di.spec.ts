import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { AddonService } from '../billing/services/addon.service';
import { SubscriptionLookupService } from '../billing/services/subscription-lookup.service';
import { SubscriptionService } from '../billing/services/subscription.service';
import { UsageService } from '../billing/services/usage.service';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { CloudflareR2Service } from '../media/cloudflare-r2.service';
import { LibrarySamplesService } from '../media-library/samples/library-samples.service';
import { QUEUES } from '../queue/queue.module';
import { AnalyticsEventEmitter } from '../realtime/analytics-event-emitter.service';
import { UsersService } from '../users/users.service';
import { WorkspaceTimezoneMoveService } from './workspace-timezone-move.service';
import { WorkspaceService } from './workspace.service';

/**
 * The live channel is the last constructor parameter and optional in the
 * TYPE only, so the positional specs can leave it out. Nest resolves it by
 * type at runtime: if nothing landed on it, the build stays green while a
 * policy change quietly tells no open tab. This pins that the container
 * puts the emitter there, with every other dependency stubbed.
 */
describe('WorkspaceService dependency injection', () => {
  it('receives the live channel', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        WorkspaceService,
        { provide: DRIZZLE, useValue: {} },
        { provide: UsageService, useValue: {} },
        { provide: UsersService, useValue: {} },
        { provide: SubscriptionService, useValue: {} },
        { provide: SubscriptionLookupService, useValue: {} },
        { provide: AddonService, useValue: {} },
        { provide: LibrarySamplesService, useValue: {} },
        { provide: CloudflareR2Service, useValue: {} },
        { provide: WorkspaceTimezoneMoveService, useValue: {} },
        { provide: getQueueToken(QUEUES.POST_PUBLISHING), useValue: {} },
        { provide: AnalyticsEventEmitter, useValue: { marker: 'realtime' } },
      ],
    }).compile();

    const service = moduleRef.get(WorkspaceService);
    // Read through the private field on purpose: which parameter the
    // provider landed on is the whole point.
    const injected = service as unknown as { realtime?: { marker?: string } };
    expect(injected.realtime?.marker).toBe('realtime');
  });
});
