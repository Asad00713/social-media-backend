/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/require-await -- test doubles are loosely typed */
import { Test } from '@nestjs/testing';
import type { ApprovalPolicy } from '../../../drizzle/schema/workspace.schema';
import { DRIZZLE } from '../../../drizzle/drizzle.module';
import { PostLabelsService } from '../../../labels/post-labels.service';
import { AnalyticsEventEmitter } from '../../../realtime/analytics-event-emitter.service';
import { newApprovalRequest, newRejection } from '../../lib/draft-approval';
import { PublisherFactory } from '../../publishers/publisher.factory';
import { PostReminderService } from '../../services/post-reminder.service';
import type { Draft } from '../types/draft.types';
import { ApprovalPolicyService } from './approval-policy.service';
import { ComposerErrorMapperService } from './composer-error-mapper.service';
import { PayloadResolverService } from './payload-resolver.service';
import {
  CHANNEL_CREDENTIALS_LOOKUP,
  PublishOrchestratorService,
  type InlinePublishInput,
} from './publish-orchestrator.service';

/**
 * "Publish now" under policy `none`: a draft still carrying approval data
 * (a request nobody answered, or one sent back) publishes, and the row it
 * writes carries no request.
 */
const input = (): InlinePublishInput => ({
  draftId: 'd1',
  base: { text: 'hello world', mediaItems: [], hashtags: [], mentions: [] },
  perPlatform: {},
  channels: [
    {
      channelId: 'c1',
      platform: 'twitter',
      publishStatus: 'queued',
      retryCount: 0,
    },
  ],
  schedule: { mode: 'now' },
});

async function make(storedApproval: unknown, policy: ApprovalPolicy) {
  const written: Array<Record<string, any>> = [];
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ metadata: { approval: storedApproval } }],
        }),
      }),
    }),
    insert: () => ({
      values: (v: Record<string, any>) => {
        written.push(v);
        return { onConflictDoUpdate: async () => undefined };
      },
    }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  };
  const publisher = {
    publish: jest.fn(async () => ({ platformPostId: 'tid_1' })),
  };
  const mod = await Test.createTestingModule({
    providers: [
      PublishOrchestratorService,
      {
        provide: PayloadResolverService,
        useValue: {
          resolve: (d: Draft, c: any) => ({
            channelId: c.channelId,
            platform: c.platform,
            text: d.base.text,
            mediaItems: [],
            hashtags: [],
            mentions: [],
            platformSpecific: {},
          }),
        },
      },
      {
        provide: ComposerErrorMapperService,
        useValue: new ComposerErrorMapperService(),
      },
      {
        provide: PublisherFactory,
        useValue: { getPublisher: () => publisher },
      },
      { provide: AnalyticsEventEmitter, useValue: { emit: jest.fn() } },
      {
        provide: CHANNEL_CREDENTIALS_LOOKUP,
        useValue: {
          getCredentials: async () => ({
            accessToken: 'tok',
            platformAccountId: 'tw-1',
            channelMetadata: {},
          }),
        },
      },
      { provide: DRIZZLE, useValue: db },
      { provide: PostReminderService, useValue: { send: jest.fn() } },
      { provide: PostLabelsService, useValue: { setForPost: jest.fn() } },
      {
        provide: ApprovalPolicyService,
        // Only forAuthor: a path still asking coversAuthor would throw.
        useValue: {
          forAuthor: jest.fn(async () => ({ policy, covers: false })),
        },
      },
    ],
  }).compile();
  return { svc: mod.get(PublishOrchestratorService), written, publisher };
}

const PENDING = newApprovalRequest('u1');

describe('PublishOrchestratorService.publishInline under policy none', () => {
  it.each([
    ['a request nobody answered', PENDING],
    ['a sent-back request', newRejection(PENDING, 'admin', 'Fix it')],
  ])('publishes a draft carrying %s, and writes no request', async (_l, a) => {
    const h = await make(a, 'none');

    const result = await h.svc.publishInline('w1', 'u1', input());

    expect(result.draftStatus).toBe('published');
    expect(h.publisher.publish).toHaveBeenCalledTimes(1);
    expect(h.written).toHaveLength(1);
    expect(h.written[0].metadata).not.toHaveProperty('approval');
  });

  it('still refuses the same draft while approvals are on (control)', async () => {
    const h = await make(PENDING, 'everyone');
    await expect(
      h.svc.publishInline('w1', 'u1', input()),
    ).rejects.toMatchObject({ response: { code: 'APPROVAL_REQUIRED' } });
    expect(h.publisher.publish).not.toHaveBeenCalled();
  });
});
