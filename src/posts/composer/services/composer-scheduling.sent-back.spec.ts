/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- test doubles are loosely typed */
import { ComposerSchedulingService } from './composer-scheduling.service';
import {
  contentFingerprint,
  newApprovalRequest,
  readApproval,
} from '../../lib/draft-approval';

/**
 * QA #19: a content edit of an approved, scheduled post is no longer refused
 * with APPROVAL_STALE. The post goes back to drafts (its job cancelled, as
 * unscheduling does), keeps the new time for when it is approved, and
 * carries a fresh approval request. A time-only move stays a direct
 * reschedule, and the owner never asks.
 */
const CHANNELS = [{ channelId: '7', platform: 'facebook' }];
const STORED_META = { hashtags: [], mentions: [], source: 'composer' };
const LATER = () => new Date(Date.now() + 3_600_000).toISOString();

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

function storedRow(over: Record<string, unknown> = {}) {
  return {
    id: 'd1',
    status: 'scheduled',
    createdById: 'author',
    content: 'caption',
    mediaItems: [],
    platformContent: {},
    targets: CHANNELS,
    jobId: 'post-d1-123',
    metadata: { ...STORED_META, approval: grantedFor('caption') },
    ...over,
  };
}

function make(existing: any[], opts: { covers?: boolean } = {}) {
  const updates: any[] = [];
  const inserts: any[] = [];
  const db = {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => existing }) }),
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
  };
  const removed: string[] = [];
  const queue = {
    getJob: jest.fn(async (id: string) => ({
      remove: jest.fn(async () => {
        removed.push(id);
      }),
    })),
    add: jest.fn(async (_n: string, _d: any, o: any) => ({ id: o.jobId })),
  };
  const calendar = {
    syncPost: jest.fn(async () => undefined),
    removePostEvent: jest.fn(async () => undefined),
  };
  const postQueue = { enforceQueueLimit: jest.fn(async () => undefined) };
  const policy = { coversAuthor: jest.fn(async () => opts.covers ?? false) };
  const svc = new ComposerSchedulingService(
    db as any,
    queue as any,
    calendar as any,
    postQueue as any,
    undefined,
    undefined,
    policy as any,
  );
  return { svc, updates, inserts, queue, removed, calendar };
}

const dto = (text: string, scheduledAt = LATER()) => ({
  draftId: 'd1',
  scheduledAt,
  base: { text, mediaItems: [], hashtags: [], mentions: [] },
  channels: CHANNELS,
});

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'resolved';
  } catch (err) {
    return (err as { response?: { code?: string } }).response?.code;
  }
};

describe('ComposerSchedulingService: an edit sends a scheduled post back for approval', () => {
  it.each(['MEMBER', 'ADMIN'] as const)(
    'a %s content edit of an approved scheduled post moves it to drafts and asks again',
    async (role) => {
      const h = make([storedRow()]);
      const when = LATER();
      const result = await h.svc.schedule(
        'w1',
        'editor',
        dto('edited', when) as any,
        role,
      );

      expect(result).toEqual({
        postId: 'd1',
        scheduledAt: new Date(when).toISOString(),
        status: 'draft',
        movedToDrafts: true,
        approvalRequested: true,
      });
      // Nothing is queued, and the old job is gone (both names, as cancel does).
      expect(h.queue.add).not.toHaveBeenCalled();
      expect(h.removed.sort()).toEqual(['composer-publish-d1', 'post-d1-123']);
      expect(h.calendar.removePostEvent).toHaveBeenCalledWith('d1');

      const write = h.updates.find((u) => u.status === 'draft');
      expect(write).toMatchObject({
        status: 'draft',
        jobId: null,
        content: 'edited',
        scheduledAt: new Date(when),
      });
      // A fresh request from the editor, no grant left over.
      const approval = readApproval(write.metadata);
      expect(approval).toMatchObject({
        requestedById: 'editor',
        approvedAt: null,
        approvedFingerprint: null,
        rejectedAt: null,
      });
      expect(approval?.byPolicy).toBeUndefined();
      expect(h.inserts).toContainEqual(
        expect.objectContaining({
          postId: 'd1',
          action: 'approval_requested',
          previousStatus: 'scheduled',
          newStatus: 'draft',
          performedById: 'editor',
        }),
      );
    },
  );

  it("a covered member's edit of the owner's scheduled post (no request on it) asks by policy", async () => {
    const h = make(
      [storedRow({ createdById: 'owner', metadata: { ...STORED_META } })],
      { covers: true },
    );
    const result = await h.svc.schedule(
      'w1',
      'member',
      dto('edited') as any,
      'MEMBER',
    );
    expect(result).toMatchObject({
      status: 'draft',
      movedToDrafts: true,
      approvalRequested: true,
    });
    const write = h.updates.find((u) => u.status === 'draft');
    const approval = readApproval(write.metadata);
    expect(approval).toMatchObject({
      requestedById: 'member',
      byPolicy: true,
    });
    // Told now, so "Send for approval" does not tell the approvers twice.
    expect(typeof approval?.notifiedAt).toBe('string');
  });

  it('a time-only move of an approved scheduled post stays a direct reschedule', async () => {
    const h = make([storedRow()]);
    const result = await h.svc.schedule(
      'w1',
      'editor',
      dto('caption') as any,
      'MEMBER',
    );
    expect(result.status).toBe('scheduled');
    expect(result).not.toHaveProperty('movedToDrafts');
    expect(h.queue.add).toHaveBeenCalledTimes(1);
  });

  it('the owner never asks: their stale edit is still refused', async () => {
    const h = make([storedRow()]);
    expect(
      await codeOf(
        h.svc.schedule('w1', 'owner', dto('edited') as any, 'OWNER'),
      ),
    ).toBe('APPROVAL_STALE');
    expect(h.updates).toEqual([]);
  });

  it('an internal caller (no role) is refused as before', async () => {
    const h = make([storedRow()]);
    expect(
      await codeOf(h.svc.schedule('w1', 'editor', dto('edited') as any)),
    ).toBe('APPROVAL_STALE');
  });

  it('a draft (not scheduled) with a stale grant is refused as before', async () => {
    const h = make([storedRow({ status: 'draft', jobId: null })]);
    expect(
      await codeOf(
        h.svc.schedule('w1', 'editor', dto('edited') as any, 'MEMBER'),
      ),
    ).toBe('APPROVAL_STALE');
    expect(h.updates).toEqual([]);
  });
});
