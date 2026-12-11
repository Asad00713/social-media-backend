import { Test } from '@nestjs/testing';
import {
  PublishOrchestratorService,
  CHANNEL_CREDENTIALS_LOOKUP,
  type InlinePublishInput,
} from './publish-orchestrator.service';
import { PayloadResolverService } from './payload-resolver.service';
import { ComposerErrorMapperService } from './composer-error-mapper.service';
import { PublisherFactory } from '../../publishers/publisher.factory';
import { AnalyticsEventEmitter } from '../../../realtime/analytics-event-emitter.service';
import { DRIZZLE } from '../../../drizzle/drizzle.module';
import type { Draft } from '../types/draft.types';
import { PostReminderService } from '../../services/post-reminder.service';
import { PostLabelsService } from '../../../labels/post-labels.service';
import { ApprovalPolicyService } from './approval-policy.service';

const baseInput = (): InlinePublishInput => ({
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

describe('PublishOrchestratorService.publishInline', () => {
  let svc: PublishOrchestratorService;
  let publisher: { publish: jest.Mock };
  let factory: { getPublisher: jest.Mock };
  let emitter: { emit: jest.Mock };
  let credentials: { getCredentials: jest.Mock };
  let reminders: { send: jest.Mock };

  const makeDb = () => ({
    // The stored row's metadata, read so campaign and labels survive.
    select: jest.fn().mockReturnValue({
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          limit: jest.fn().mockResolvedValue([]),
        }),
      }),
    }),
    insert: jest.fn().mockReturnValue({
      values: jest.fn().mockReturnValue({
        onConflictDoUpdate: jest.fn().mockResolvedValue(undefined),
      }),
    }),
    update: jest.fn().mockReturnValue({
      set: jest.fn().mockReturnValue({
        where: jest.fn().mockResolvedValue(undefined),
      }),
    }),
  });

  beforeEach(async () => {
    publisher = { publish: jest.fn() };
    factory = { getPublisher: jest.fn().mockReturnValue(publisher) };
    emitter = { emit: jest.fn() };
    reminders = { send: jest.fn().mockResolvedValue(undefined) };
    credentials = {
      getCredentials: jest.fn().mockResolvedValue({
        accessToken: 'tok',
        platformAccountId: 'tw-1',
        channelMetadata: {},
      }),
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
        { provide: PublisherFactory, useValue: factory },
        { provide: AnalyticsEventEmitter, useValue: emitter },
        { provide: CHANNEL_CREDENTIALS_LOOKUP, useValue: credentials },
        { provide: DRIZZLE, useValue: makeDb() },
        { provide: PostReminderService, useValue: reminders },
        { provide: PostLabelsService, useValue: { setForPost: jest.fn() } },
        {
          provide: ApprovalPolicyService,
          useValue: {
            forAuthor: jest.fn(() =>
              Promise.resolve({ policy: 'members', covers: false }),
            ),
          },
        },
      ],
    }).compile();

    svc = mod.get(PublishOrchestratorService);
  });

  it('publishes a single Twitter channel successfully', async () => {
    publisher.publish.mockResolvedValue({
      platformPostId: 'tid_1',
      platformPostUrl: 'https://x.com/i/web/status/tid_1',
    });

    const result = await svc.publishInline('w1', 'u1', baseInput());

    expect(result.draftStatus).toBe('published');
    expect(result.postId).toBe('d1');
    expect(result.channels[0]).toMatchObject({
      channelId: 'c1',
      publishStatus: 'published',
      platformPostId: 'tid_1',
    });
    const stateEvents = emitter.emit.mock.calls.filter(
      (c) => c[1] === 'composer.publish.state.changed',
    );
    expect(stateEvents.length).toBe(2);
    expect(stateEvents[0][2].status).toBe('publishing');
    expect(stateEvents[1][2].status).toBe('published');
  });

  it('"Remind me" on Instagram sends the reminder now and publishes nothing there', async () => {
    publisher.publish.mockResolvedValue({ platformPostId: 'tid_1' });
    const input: InlinePublishInput = {
      ...baseInput(),
      base: {
        text: 'hello world',
        mediaItems: [
          { id: 'm1', type: 'image', url: 'https://cdn/a.jpg', sizeBytes: 1 },
        ],
        hashtags: [],
        mentions: [],
      },
      perPlatform: {
        instagram: {
          inheritsFromBase: true,
          overrides: {},
          platformSpecific: { publishMode: 'remind', frameNote: 'Poll' } as any,
        },
      },
      channels: [
        {
          channelId: 'c9',
          platform: 'instagram',
          publishStatus: 'queued',
          retryCount: 0,
        },
        {
          channelId: 'c1',
          platform: 'twitter',
          publishStatus: 'queued',
          retryCount: 0,
        },
      ],
    };

    const result = await svc.publishInline('w1', 'u1', input);

    expect(reminders.send).toHaveBeenCalledWith({
      userId: 'u1',
      workspaceId: 'w1',
      postId: 'd1',
      channelId: 'c9',
      content: {
        platform: 'instagram',
        caption: 'hello world',
        mediaUrls: ['https://cdn/a.jpg'],
        note: 'Poll',
      },
    });
    expect(publisher.publish).toHaveBeenCalledTimes(1);
    expect(credentials.getCredentials).toHaveBeenCalledTimes(1);
    expect(credentials.getCredentials).toHaveBeenCalledWith('w1', 'c1');
    expect(result.draftStatus).toBe('published');
    const ig = result.channels.find((c) => c.channelId === 'c9');
    expect(ig?.publishStatus).toBe('published');
    expect(typeof ig?.reminderSentAt).toBe('string');
    expect(ig?.platformPostId).toBeUndefined();
  });

  it('a reminder that cannot be sent fails that channel', async () => {
    // "network down" would read as a platform connection problem if it went
    // through the platform classifier.
    reminders.send.mockRejectedValue(new Error('network down'));
    const input: InlinePublishInput = {
      ...baseInput(),
      perPlatform: {
        facebook: {
          inheritsFromBase: true,
          overrides: {},
          platformSpecific: { publishMode: 'remind' } as any,
        },
      },
      channels: [
        {
          channelId: 'c5',
          platform: 'facebook',
          publishStatus: 'queued',
          retryCount: 0,
        },
      ],
    };
    const result = await svc.publishInline('w1', 'u1', input);
    expect(result.draftStatus).toBe('failed');
    expect(publisher.publish).not.toHaveBeenCalled();
    expect(result.channels[0]).toMatchObject({
      publishStatus: 'failed',
      errorCode: 'reminder_failed',
      errorMessage: 'Could not send your reminder: network down',
    });
  });

  it('marks channel failed with classified error and overall failed', async () => {
    publisher.publish.mockRejectedValue(
      new Error('Request failed with status 401: invalid_token'),
    );

    const result = await svc.publishInline('w1', 'u1', baseInput());

    expect(result.draftStatus).toBe('failed');
    expect(result.channels[0]).toMatchObject({
      publishStatus: 'failed',
      errorCode: 'auth_failed',
    });
  });

  it('mixed success/failure -> partial_success', async () => {
    publisher.publish
      .mockResolvedValueOnce({ platformPostId: 'tid_1', platformPostUrl: 'u1' })
      .mockRejectedValueOnce(new Error('429 rate limit'));

    const input: InlinePublishInput = {
      ...baseInput(),
      channels: [
        {
          channelId: 'c1',
          platform: 'twitter',
          publishStatus: 'queued',
          retryCount: 0,
        },
        {
          channelId: 'c2',
          platform: 'twitter',
          publishStatus: 'queued',
          retryCount: 0,
        },
      ],
    };

    const result = await svc.publishInline('w1', 'u1', input);

    expect(result.draftStatus).toBe('partial_success');
    expect(result.channels[0].publishStatus).toBe('published');
    expect(result.channels[1].publishStatus).toBe('failed');
    expect(result.channels[1].errorCode).toBe('rate_limited');
  });

  it('retry filters to specified channelIds and increments retryCount', async () => {
    publisher.publish.mockResolvedValue({
      platformPostId: 'tid_2',
      platformPostUrl: 'u2',
    });

    const input: InlinePublishInput = {
      ...baseInput(),
      channels: [
        {
          channelId: 'c1',
          platform: 'twitter',
          publishStatus: 'published',
          retryCount: 0,
          platformPostId: 'tid_1',
        },
        {
          channelId: 'c2',
          platform: 'twitter',
          publishStatus: 'failed',
          retryCount: 1,
          errorCode: 'rate_limited',
        },
      ],
      retryChannelIds: ['c2'],
    };

    const result = await svc.publishInline('w1', 'u1', input);

    expect(publisher.publish).toHaveBeenCalledTimes(1);
    expect(result.channels.find((c) => c.channelId === 'c2')?.retryCount).toBe(
      2,
    );
    expect(
      result.channels.find((c) => c.channelId === 'c2')?.publishStatus,
    ).toBe('published');
    expect(
      result.channels.find((c) => c.channelId === 'c1')?.publishStatus,
    ).toBe('published');
  });

  it('throws if input has no channels', async () => {
    await expect(
      svc.publishInline('w1', 'u1', { ...baseInput(), channels: [] }),
    ).rejects.toThrow(/no channels/i);
  });

  // D5/S2: a template's {{blank}} never goes out, and nothing is written.
  it('refuses a caption with an unfilled template blank before touching the row', async () => {
    const db = (svc as any).db;
    await expect(
      svc.publishInline('w1', 'u1', {
        ...baseInput(),
        base: { ...baseInput().base, text: 'Meet our {{product_name}}' },
      }),
    ).rejects.toThrow(/\{\{product_name\}\}/);
    expect(db.insert).not.toHaveBeenCalled();
    expect(publisher.publish).not.toHaveBeenCalled();
  });

  it('does not block on a blank left in a platform this publish does not send to', async () => {
    publisher.publish.mockResolvedValue({ platformPostId: 'tid_1' });
    const result = await svc.publishInline('w1', 'u1', {
      ...baseInput(),
      perPlatform: {
        bluesky: {
          inheritsFromBase: false,
          overrides: { text: 'Out {{date}}' },
          platformSpecific: {},
        },
      },
    });
    expect(result.draftStatus).toBe('published');
  });
});
