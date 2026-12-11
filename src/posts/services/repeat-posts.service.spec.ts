/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- test doubles are loosely typed */
import type { ApprovalPolicy } from '../../drizzle/schema/workspace.schema';
import { getTableName } from 'drizzle-orm';
import { RepeatPostsService } from './repeat-posts.service';
import { seriesPostId } from '../lib/recurrence';
import {
  approvalState,
  contentFingerprint,
  newApprovalRequest,
  readApproval,
} from '../lib/draft-approval';

const AT = new Date('2026-10-15T04:30:00Z'); // Thu 9:30 AM Karachi
const NOW = new Date('2026-10-15T04:30:05Z');
const NEXT_ID = seriesPostId('s1', 2);

const recurrence = (over: any = {}) => ({
  freq: 'weekly',
  interval: 1,
  ends: { type: 'never' },
  seriesId: 's1',
  occurrence: 1,
  anchorDate: '2026-10-15',
  time: '09:30',
  ...over,
});

const post = (over: any = {}): any => ({
  id: 'p1',
  workspaceId: 'w1',
  createdById: 'u1',
  content: 'Iced latte is back',
  mediaItems: [{ url: 'https://cdn/x.jpg', type: 'image' }],
  platformContent: { instagram: { platformSpecific: { frameNote: 'n' } } },
  targets: [
    {
      channelId: '7',
      platform: 'instagram',
      status: 'published',
      platformPostId: 'ig-1',
      publishStatus: 'published',
    },
  ],
  status: 'scheduled',
  scheduledAt: AT,
  jobId: 'composer-publish-p1',
  metadata: {
    source: 'composer',
    hashtags: ['#a'],
    campaignId: 'c1',
    schedule: {
      mode: 'all_same_time',
      scheduleAt: AT.toISOString(),
      recurrence: recurrence(),
    },
  },
  ...over,
});

function make(
  opts: {
    inserted?: boolean;
    existing?: any;
    workspaceLive?: boolean;
    /** Whether the workspace approval policy covers the author. */
    covers?: boolean;
    /** The workspace approval policy; on ('members') unless a test says. */
    policy?: ApprovalPolicy;
  } = {},
) {
  const inserts: any[] = [];
  const db = {
    /**
     * TABLE-KEYED, not positional.
     *
     * This fake used to count calls - "first select is the timezone, second is
     * the existing row" - and that broke the moment `ensureNext` grew a THIRD
     * read: the workspace-liveness check, which now runs before either of the
     * others. Every test then got the timezone row for its liveness check and
     * `undefined` for its timezone.
     *
     * Keyed on the table instead, so adding or reordering a read cannot
     * silently shift what each one receives.
     */
    select: jest.fn(() => ({
      from: (table: unknown) => {
        const name = getTableName(table as never);
        if (name === 'workspace') {
          // `isWorkspaceLive` reads this; `loadWorkspaceTimezone` reads the
          // same table for its zone. One row serves both - a live workspace
          // in Asia/Karachi. `workspaceLive: false` is the deleted case: the
          // series must stop before it creates anything.
          const rows =
            opts.workspaceLive === false
              ? []
              : [{ id: 'w1', timezone: 'Asia/Karachi' }];
          return {
            where: () => Promise.resolve(rows),
          };
        }
        return {
          where: () => ({
            limit: async () => (opts.existing ? [opts.existing] : []),
          }),
        };
      },
    })),
    insert: jest.fn(() => ({
      values: (v: any) => {
        inserts.push(v);
        return {
          onConflictDoNothing: () => ({
            returning: async () =>
              opts.inserted === false ? [] : [{ id: v.id }],
          }),
        };
      },
    })),
  };
  const queue = { add: jest.fn(async () => ({})) };
  const calendar = { syncPost: jest.fn(async () => undefined) };
  // Only forAuthor: a path still asking coversAuthor would throw.
  const policy = {
    forAuthor: jest.fn(async () => ({
      policy: opts.policy ?? 'members',
      covers: opts.covers ?? false,
    })),
  };
  const svc = new RepeatPostsService(
    db as any,
    queue as any,
    calendar as any,
    policy as any,
  );
  return { svc, db, queue, calendar, inserts, policy };
}

describe('RepeatPostsService.ensureNext', () => {
  it('does nothing for a post that does not repeat', async () => {
    const { svc, db, queue } = make();
    const plain = post({ metadata: { source: 'composer' } });
    await expect(svc.ensureNext(plain, NOW)).resolves.toBeNull();
    expect(db.select).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('inserts the next post as a fresh scheduled copy, a week on at the same time', async () => {
    const { svc, inserts } = make();
    await expect(svc.ensureNext(post(), NOW)).resolves.toBe(NEXT_ID);
    expect(inserts).toHaveLength(1);
    const row = inserts[0];
    expect(row).toMatchObject({
      id: NEXT_ID,
      workspaceId: 'w1',
      createdById: 'u1',
      content: 'Iced latte is back',
      status: 'scheduled',
      scheduledAt: new Date('2026-10-22T04:30:00Z'),
      jobId: `composer-publish-${NEXT_ID}`,
      publishedAt: null,
      lastError: null,
    });
    expect(row.platformContent).toEqual(post().platformContent);
    // Nothing of the published post's outcome is carried over.
    expect(row.targets).toEqual([
      {
        channelId: '7',
        platform: 'instagram',
        status: 'draft',
        publishStatus: 'queued',
        retryCount: 0,
      },
    ]);
    // Campaign membership is not inherited; the rule moves one place on.
    expect(row.metadata.campaignId).toBeUndefined();
    expect(row.metadata.hashtags).toEqual(['#a']);
    expect(row.metadata.schedule).toEqual({
      mode: 'all_same_time',
      scheduleAt: '2026-10-22T04:30:00.000Z',
      recurrence: recurrence({ occurrence: 2 }),
    });
  });

  it('enqueues the next post on its own fixed job id, delayed to its time', async () => {
    const { svc, queue, calendar } = make();
    await svc.ensureNext(post(), NOW);
    expect(queue.add).toHaveBeenCalledWith(
      'publish',
      { postId: NEXT_ID },
      {
        jobId: `composer-publish-${NEXT_ID}`,
        delay: new Date('2026-10-22T04:30:00Z').getTime() - NOW.getTime(),
        attempts: 3,
      },
    );
    expect(calendar.syncPost).toHaveBeenCalledWith(NEXT_ID);
  });

  it('a retry finds the row it created and only re-adds the same job', async () => {
    const { svc, queue, inserts } = make({
      inserted: false,
      existing: { status: 'scheduled', jobId: `composer-publish-${NEXT_ID}` },
    });
    await svc.ensureNext(post(), NOW);
    expect(inserts).toHaveLength(1); // the conflicting insert, a no-op
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect((queue.add.mock.calls[0] as any[])[2].jobId).toBe(
      `composer-publish-${NEXT_ID}`,
    );
  });

  it('does not re-enqueue a next post someone has moved or unscheduled', async () => {
    for (const existing of [
      { status: 'scheduled', jobId: 'post-x-123' },
      { status: 'draft', jobId: null },
      undefined,
    ]) {
      const { svc, queue } = make({ inserted: false, existing });
      await svc.ensureNext(post(), NOW);
      expect(queue.add).not.toHaveBeenCalled();
    }
  });

  it('creates nothing once the series has ended', async () => {
    const { svc, db, queue } = make();
    const last = post({
      metadata: {
        schedule: {
          recurrence: recurrence({
            occurrence: 4,
            ends: { type: 'after', count: 4 },
          }),
        },
      },
    });
    await expect(svc.ensureNext(last, NOW)).resolves.toBeNull();
    expect(db.insert).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  /**
   * A deleted workspace's series stops, and stops BEFORE it creates anything.
   *
   * Deleting a workspace is a soft delete that marks only the `workspace`
   * row, so every post in it still reads as live. Without this the series went
   * on inserting a new `posts` row and enqueueing a job on every iteration,
   * until the purge 30 days later.
   *
   * The check has to be a return, not a filter on a read: the first attempt at
   * this guard sat on the read inside the `inserted.length === 0` branch - the
   * conflict-retry path, never entered on a normal run - so it stopped
   * nothing. Hence the assertions on `insert` and `queue.add`, not on a
   * returned value alone.
   */
  it('stops the series when the workspace is deleted, creating nothing', async () => {
    const { svc, db, queue } = make({ workspaceLive: false });
    await expect(svc.ensureNext(post(), NOW)).resolves.toBeNull();
    expect(db.insert).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('ignores a malformed stored rule', async () => {
    const { svc, db } = make();
    const bad = post({
      metadata: { schedule: { recurrence: recurrence({ interval: 0 }) } },
    });
    await expect(svc.ensureNext(bad, NOW)).resolves.toBeNull();
    expect(db.insert).not.toHaveBeenCalled();
  });
});

describe('RepeatPostsService.ensureNext with "Use your variations"', () => {
  const CAPTION = 'Iced latte is {back|here again|on the bar}';
  const thread = [
    { text: 'one {a|b}', mediaItems: [] },
    { text: 'two {c|d}', mediaItems: [] },
  ];
  // As the composer schedules it: post 1's wordings resolved into each
  // channel's overrides, the captions with their groups kept by the series.
  const rotating = (over: any = {}) =>
    post({
      content: CAPTION,
      platformContent: {
        instagram: {
          inheritsFromBase: true,
          overrides: { text: 'Iced latte is back' },
          platformSpecific: { frameNote: 'n' },
        },
        facebook: {
          inheritsFromBase: true,
          overrides: { text: 'Iced latte is here again' },
          platformSpecific: {},
        },
        // Picked: never a source, so it keeps its wording.
        linkedin: {
          inheritsFromBase: true,
          overrides: { text: 'Iced latte is on the bar' },
          platformSpecific: {},
          variationPick: 2,
        },
        twitter: {
          inheritsFromBase: false,
          overrides: { text: 'one a' },
          platformSpecific: {
            thread: [
              { text: 'one a', mediaItems: [] },
              { text: 'two c', mediaItems: [] },
            ],
          },
        },
      },
      metadata: {
        source: 'composer',
        thread: [
          { text: 'one a', mediaItems: [] },
          { text: 'two c', mediaItems: [] },
        ],
        schedule: {
          mode: 'all_same_time',
          scheduleAt: AT.toISOString(),
          recurrence: recurrence({
            rotateVariations: true,
            variations: {
              instagram: { text: CAPTION, index: 0 },
              facebook: { text: CAPTION, index: 1 },
              twitter: {
                text: 'one {a|b}',
                thread: thread.map((t) => t.text),
                index: 0,
              },
            },
          }),
        },
      },
      ...over,
    });

  it('the next post publishes each rotating channel’s next wording', async () => {
    const { svc, inserts } = make();
    await svc.ensureNext(rotating(), NOW);
    const pc = inserts[0].platformContent;
    expect(pc.instagram.overrides.text).toBe('Iced latte is here again');
    expect(pc.instagram.platformSpecific).toEqual({ frameNote: 'n' });
    expect(pc.facebook.overrides.text).toBe('Iced latte is on the bar');
    // A pick wins: the same wording on every post.
    expect(pc.linkedin.overrides.text).toBe('Iced latte is on the bar');
    // A thread turns with its caption, and X's metadata copy with it.
    expect(pc.twitter.overrides.text).toBe('one b');
    expect(pc.twitter.platformSpecific.thread).toEqual([
      { text: 'one b', mediaItems: [] },
      { text: 'two d', mediaItems: [] },
    ]);
    expect(inserts[0].metadata.thread).toEqual(
      pc.twitter.platformSpecific.thread,
    );
    // The base keeps its groups.
    expect(inserts[0].content).toBe(CAPTION);
  });

  it('stores the series one wording on, so the post after continues from there', async () => {
    const { svc, inserts } = make();
    await svc.ensureNext(rotating(), NOW);
    expect(inserts[0].metadata.schedule.recurrence).toMatchObject({
      occurrence: 2,
      rotateVariations: true,
      variations: {
        instagram: { index: 1 },
        facebook: { index: 2 },
        twitter: { index: 1 },
      },
    });
  });

  it('wraps: post 4 of a three-wording caption is wording 1 again', async () => {
    const { svc, inserts } = make();
    const third = rotating();
    third.metadata.schedule.recurrence.occurrence = 3;
    third.metadata.schedule.recurrence.variations.instagram.index = 2;
    await svc.ensureNext(third, NOW);
    expect(inserts[0].platformContent.instagram.overrides.text).toBe(
      'Iced latte is back',
    );
  });

  it('with the switch off, the next post repeats this one’s wording', async () => {
    const { svc, inserts } = make();
    const off = rotating();
    delete off.metadata.schedule.recurrence.rotateVariations;
    await svc.ensureNext(off, NOW);
    expect(inserts[0].platformContent.instagram.overrides.text).toBe(
      'Iced latte is back',
    );
    expect(inserts[0].platformContent.facebook.overrides.text).toBe(
      'Iced latte is here again',
    );
    expect(inserts[0].metadata.schedule.recurrence).not.toHaveProperty(
      'variations',
    );
  });

  describe('"Needs approval"', () => {
    const grantFor = (row: any) => ({
      ...newApprovalRequest('u1', new Date('2026-10-01T00:00:00Z')),
      approvedById: 'boss',
      approvedAt: '2026-10-02T00:00:00.000Z',
      approvedFingerprint: contentFingerprint(row),
    });

    it("a repeat rule added after the grant: a covered author's next post is a draft with no job", async () => {
      // Approved as a one-off: the grant's fingerprint has no repeat rule.
      const oneOff = post();
      const { schedule: _s, ...metaNoRule } = oneOff.metadata;
      void _s;
      const approval = grantFor({ ...oneOff, metadata: metaNoRule });
      const fired = post({ metadata: { ...oneOff.metadata, approval } });
      const { svc, inserts, queue } = make({ covers: true });
      await expect(svc.ensureNext(fired, NOW)).resolves.toBe(NEXT_ID);
      expect(inserts).toHaveLength(1);
      expect(inserts[0]).toMatchObject({ status: 'draft', jobId: null });
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('a grant voided by a metadata-only edit: the next post is a draft', async () => {
      const original = post();
      const approval = grantFor(original);
      const fired = post({
        metadata: { ...original.metadata, firstComment: 'edited', approval },
      });
      const { svc, inserts, queue } = make({ covers: true });
      await svc.ensureNext(fired, NOW);
      expect(inserts[0].status).toBe('draft');
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('a covered author with no approval at all: the next post is a draft that asks for one', async () => {
      const { svc, inserts, queue } = make({ covers: true });
      await svc.ensureNext(post(), NOW);
      expect(inserts[0].status).toBe('draft');
      expect(readApproval(inserts[0].metadata)).toMatchObject({
        requestedById: 'u1',
        approvedAt: null,
        byPolicy: true,
      });
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('an approved series goes on: the next post is scheduled with the grant re-pinned to it', async () => {
      const original = post();
      const fired = post({
        metadata: { ...original.metadata, approval: grantFor(original) },
      });
      const { svc, inserts, queue } = make({ covers: true });
      await svc.ensureNext(fired, NOW);
      expect(inserts[0].status).toBe('scheduled');
      expect(queue.add).toHaveBeenCalledTimes(1);
      const next = inserts[0];
      expect(next.metadata.approval.approvedById).toBe('boss');
      expect(
        approvalState(readApproval(next.metadata), contentFingerprint(next)),
      ).toBe('approved');
    });

    it("an author the policy does not cover keeps today's behaviour: scheduled", async () => {
      const { svc, inserts, queue } = make({ covers: false });
      await svc.ensureNext(post(), NOW);
      expect(inserts[0].status).toBe('scheduled');
      expect(queue.add).toHaveBeenCalledTimes(1);
    });

    it('a stale VOLUNTARY grant on an uncovered author: the next post is a held draft, not scheduled', async () => {
      // The author asked for approval themselves (no policy), it was granted,
      // then the content was edited: the grant no longer covers the source.
      // The copy must not publish as if it had been approved.
      const original = post();
      const fired = post({
        metadata: {
          ...original.metadata,
          firstComment: 'edited',
          approval: grantFor(original),
        },
      });
      const { svc, inserts, queue } = make({ covers: false });
      await expect(svc.ensureNext(fired, NOW)).resolves.toBe(NEXT_ID);
      expect(inserts).toHaveLength(1);
      expect(inserts[0]).toMatchObject({ status: 'draft', jobId: null });
      expect(readApproval(inserts[0].metadata)).toMatchObject({
        approvedAt: null,
      });
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('a still-pending voluntary request on an uncovered author: the next post is a held draft', async () => {
      const fired = post({
        metadata: {
          ...post().metadata,
          approval: newApprovalRequest('u1', new Date('2026-10-01T00:00:00Z')),
        },
      });
      const { svc, inserts, queue } = make({ covers: false });
      await svc.ensureNext(fired, NOW);
      expect(inserts[0]).toMatchObject({ status: 'draft', jobId: null });
      expect(queue.add).not.toHaveBeenCalled();
    });

    describe('under policy none, approval data on the source is inert', () => {
      it.each([
        [
          'a request nobody answered',
          () => newApprovalRequest('u1', new Date('2026-10-01T00:00:00Z')),
        ],
        ['a grant an edit voided', () => grantFor(post())],
        ['a grant that still covers it', () => grantFor(post())],
      ])(
        'a source carrying %s: the next post is scheduled, with no request',
        async (label, approval) => {
          const original = post();
          const fired = post({
            metadata: {
              ...original.metadata,
              ...(label === 'a grant an edit voided'
                ? { firstComment: 'edited' }
                : {}),
              approval: approval(),
            },
          });
          const { svc, inserts, queue } = make({ policy: 'none' });
          await expect(svc.ensureNext(fired, NOW)).resolves.toBe(NEXT_ID);
          expect(inserts).toHaveLength(1);
          expect(inserts[0].status).toBe('scheduled');
          expect(inserts[0].metadata).not.toHaveProperty('approval');
          expect(queue.add).toHaveBeenCalledTimes(1);
        },
      );
    });

    it('a valid voluntary grant on an uncovered author still re-pins and schedules', async () => {
      const original = post();
      const fired = post({
        metadata: { ...original.metadata, approval: grantFor(original) },
      });
      const { svc, inserts, queue } = make({ covers: false });
      await svc.ensureNext(fired, NOW);
      expect(inserts[0].status).toBe('scheduled');
      expect(queue.add).toHaveBeenCalledTimes(1);
    });
  });
});
