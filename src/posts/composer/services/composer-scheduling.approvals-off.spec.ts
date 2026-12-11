/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- test doubles are loosely typed */
import type { ApprovalPolicy } from '../../../drizzle/schema/workspace.schema';
import {
  contentFingerprint,
  newApprovalRequest,
  newRejection,
} from '../../lib/draft-approval';
import { ComposerSchedulingService } from './composer-scheduling.service';

/**
 * Policy `none`: approval data a post still carries (written before the
 * switch, or by the old frontend while `none` was the default) is inert.
 * Scheduling, rescheduling and editing a scheduled post all go through;
 * nothing is refused, nothing is sent back, and no request is written.
 */
const CHANNELS = [{ channelId: '7', platform: 'facebook' }];
const STORED_META = { hashtags: [], mentions: [], source: 'composer' };
const LATER = (h = 1) => new Date(Date.now() + h * 3_600_000).toISOString();

function grantedFor(text: string) {
  return {
    ...newApprovalRequest('author'),
    approvedById: 'admin',
    approvedAt: new Date().toISOString(),
    approvedFingerprint: contentFingerprint({
      content: text,
      mediaItems: [],
      platformContent: {},
      targets: CHANNELS,
      metadata: STORED_META,
    }),
  };
}

const PENDING = newApprovalRequest('author');
const SENT_BACK = newRejection(PENDING, 'admin', 'Fix it');

function row(over: Record<string, unknown> = {}) {
  return {
    id: 'd1',
    status: 'draft',
    createdById: 'author',
    content: 'caption',
    mediaItems: [],
    platformContent: {},
    targets: CHANNELS,
    jobId: null,
    metadata: { ...STORED_META, approval: PENDING },
    ...over,
  };
}

function make(existing: any[], policy: ApprovalPolicy = 'none') {
  const updates: any[] = [];
  const inserts: any[] = [];
  const txUpdates: any[] = [];
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => existing }),
      }),
    }),
    insert: () => ({
      values: async (v: any) => {
        inserts.push(v);
      },
    }),
    update: () => ({
      set: (v: any) => {
        updates.push(v);
        return { where: async () => undefined };
      },
    }),
    transaction: async (fn: (t: unknown) => unknown) =>
      fn({
        update: () => ({
          set: (v: any) => {
            txUpdates.push(v);
            return { where: () => ({ returning: async () => [{ id: 'd1' }] }) };
          },
        }),
        insert: () => ({ values: async () => undefined }),
      }),
  };
  const queue = {
    getJob: jest.fn(async () => null),
    add: jest.fn(async (_n: string, _d: any, o: any) => ({ id: o.jobId })),
  };
  // Only forAuthor: a path that still asked coversAuthor would throw here.
  const approvalPolicy = {
    forAuthor: jest.fn(async () => ({
      policy,
      covers: policy === 'members',
    })),
  };
  const svc = new ComposerSchedulingService(
    db as any,
    queue as any,
    {
      syncPost: jest.fn(async () => undefined),
      removePostEvent: jest.fn(async () => undefined),
    } as any,
    { enforceQueueLimit: jest.fn(async () => undefined) } as any,
    undefined,
    undefined,
    approvalPolicy as any,
  );
  return { svc, updates, inserts, txUpdates, queue, approvalPolicy };
}

const dto = (text: string, scheduledAt = LATER()) => ({
  draftId: 'd1',
  scheduledAt,
  base: { text, mediaItems: [], hashtags: [], mentions: [] },
  channels: CHANNELS,
});

/** Every metadata object the service wrote, on a row or in the claim. */
const writtenMetadata = (h: ReturnType<typeof make>) =>
  [...h.updates, ...h.inserts, ...h.txUpdates]
    .map((w) => w.metadata)
    .filter((m) => m !== undefined);

describe('ComposerSchedulingService under policy none', () => {
  it.each([
    ['a request nobody answered', PENDING],
    ['a sent-back request', SENT_BACK],
  ])('schedules a draft carrying %s, and writes no request', async (_l, a) => {
    const h = make([row({ metadata: { ...STORED_META, approval: a } })]);

    const result = await h.svc.schedule(
      'w1',
      'author',
      dto('caption') as any,
      'MEMBER',
    );

    expect(result.status).toBe('scheduled');
    expect(h.queue.add).toHaveBeenCalledTimes(1);
    expect(writtenMetadata(h).length).toBeGreaterThan(0);
    for (const m of writtenMetadata(h))
      expect(m).not.toHaveProperty('approval');
  });

  it.each(['MEMBER', 'ADMIN'] as const)(
    "a %s's content edit of a scheduled post with an old grant stays scheduled: no send-back, no notice",
    async (role) => {
      const h = make([
        row({
          status: 'scheduled',
          jobId: 'post-d1-1',
          metadata: { ...STORED_META, approval: grantedFor('caption') },
        }),
      ]);

      const result = await h.svc.schedule(
        'w1',
        'editor',
        dto('edited') as any,
        role,
      );

      expect(result).toEqual({
        postId: 'd1',
        scheduledAt: expect.any(String),
        status: 'scheduled',
      });
      // No claim back to drafts, and no "tell the approvers".
      expect(h.txUpdates).toEqual([]);
      expect(result).not.toHaveProperty('notifyApprovers');
      expect(h.queue.add).toHaveBeenCalledTimes(1);
      for (const m of writtenMetadata(h)) {
        expect(m).not.toHaveProperty('approval');
      }
    },
  );

  it('a time-only move of a scheduled post carrying a pending request goes through', async () => {
    const h = make([row({ status: 'scheduled', jobId: 'post-d1-1' })]);

    const result = await h.svc.schedule(
      'w1',
      'author',
      dto('caption', LATER(5)) as any,
      'MEMBER',
    );

    expect(result.status).toBe('scheduled');
    for (const m of writtenMetadata(h))
      expect(m).not.toHaveProperty('approval');
  });

  it('a time per channel splits a draft carrying a pending request, no part carrying one', async () => {
    const h = make([row()]);

    const result = await h.svc.schedule(
      'w1',
      'author',
      {
        draftId: 'd1',
        scheduleMode: 'per_channel',
        base: { text: 'caption', mediaItems: [], hashtags: [], mentions: [] },
        channels: [
          { channelId: '7', platform: 'facebook', scheduleAt: LATER(1) },
          { channelId: '8', platform: 'twitter', scheduleAt: LATER(2) },
        ],
      } as any,
      'MEMBER',
    );

    expect(result.siblings).toHaveLength(2);
    expect(h.queue.add).toHaveBeenCalledTimes(2);
    expect(writtenMetadata(h)).toHaveLength(2);
    for (const m of writtenMetadata(h))
      expect(m).not.toHaveProperty('approval');
  });

  it('reads the policy once per schedule', async () => {
    const h = make([row({ status: 'scheduled', jobId: 'post-d1-1' })]);
    await h.svc.schedule('w1', 'editor', dto('edited') as any, 'MEMBER');
    expect(h.approvalPolicy.forAuthor).toHaveBeenCalledTimes(1);
  });
});

describe('ComposerSchedulingService with approvals on (control)', () => {
  it('still refuses a draft whose request nobody answered', async () => {
    // The same row under a policy that is on: proves the data above is
    // what would have blocked it.
    const h = make([row()], 'everyone');
    await expect(
      h.svc.schedule('w1', 'author', dto('caption') as any, 'MEMBER'),
    ).rejects.toMatchObject({ response: { code: 'APPROVAL_REQUIRED' } });
  });

  it('still sends a content edit of an approved scheduled post back', async () => {
    const h = make(
      [
        row({
          status: 'scheduled',
          jobId: 'post-d1-1',
          metadata: { ...STORED_META, approval: grantedFor('caption') },
        }),
      ],
      'everyone',
    );
    const result = await h.svc.schedule(
      'w1',
      'editor',
      dto('edited') as any,
      'MEMBER',
    );
    expect(result).toMatchObject({ status: 'draft', movedToDrafts: true });
  });
});
