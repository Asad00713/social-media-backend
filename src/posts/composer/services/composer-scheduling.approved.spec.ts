/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- test doubles are loosely typed */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ComposerSchedulingService } from './composer-scheduling.service';

/**
 * `scheduleApproved` exists because `schedule()` is a full upsert: it writes
 * `content`, `mediaItems`, `targets`, `platformContent` and a freshly built
 * `metadata` from its DTO. Approving a draft has no DTO — only the stored
 * row — so going through `schedule()` would mean rebuilding the DTO from the
 * row and writing the row back over itself. Any field the rebuild missed
 * (labels, campaignId, recurrence, perPlatform, title, scheduleMode) would be
 * erased, and `hashtags`/`mentions`/`linkPreview` are inside the approval
 * fingerprint, so a near-miss would make `schedule()`'s own
 * `assertApprovedFor` reject the grant that was just written.
 *
 * So this path touches the schedule and nothing else: status, scheduledAt,
 * the job, the job id. Content is never rewritten, which is why the grant
 * stays valid and no stored field can go missing.
 */
function make(existing: any[]) {
  const updates: any[] = [];
  const inserted: any[] = [];
  const db = {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => existing }) }),
    }),
    insert: () => ({
      values: async (v: any) => {
        inserted.push(v);
      },
    }),
    update: () => ({
      set: (v: any) => {
        updates.push(v);
        return { where: async () => undefined };
      },
    }),
  };
  const jobs = new Map<string, { remove: jest.Mock }>();
  const removed: string[] = [];
  const addJob = (id: string) =>
    jobs.set(id, {
      remove: jest.fn(async () => {
        removed.push(id);
      }),
    });
  const queue = {
    getJob: jest.fn(async (id: string) => jobs.get(id) ?? null),
    add: jest.fn(async (_n: string, _d: any, opts: any) => ({
      id: opts.jobId,
    })),
  };
  const calendar = {
    syncPost: jest.fn(async () => undefined),
    removePostEvent: jest.fn(async () => undefined),
  };
  const postQueue = { enforceQueueLimit: jest.fn(async () => undefined) };
  const svc = new ComposerSchedulingService(
    db as any,
    queue as any,
    calendar as any,
    postQueue as any,
  );
  return {
    svc,
    updates,
    inserted,
    queue,
    calendar,
    postQueue,
    removed,
    addJob,
  };
}

const SOON = () => new Date(Date.now() + 3_600_000);

/** A draft the approver just granted, carrying its own time. */
function draft(over: any = {}) {
  return {
    id: 'd1',
    status: 'draft',
    scheduledAt: SOON(),
    targets: [{ channelId: '7', platform: 'facebook', status: 'draft' }],
    ...over,
  };
}

describe('ComposerSchedulingService.scheduleApproved', () => {
  it('moves the draft to scheduled at its own time', async () => {
    const at = SOON();
    const { svc, updates } = make([draft({ scheduledAt: at })]);
    const result = await svc.scheduleApproved('w1', 'u1', 'd1');
    expect(result).toEqual({
      postId: 'd1',
      scheduledAt: at.toISOString(),
      status: 'scheduled',
    });
    const status = updates.find((u) => u.status === 'scheduled');
    expect(status).toBeDefined();
    expect(status.scheduledAt).toEqual(at);
  });

  it('never rewrites the content, the targets or the metadata', async () => {
    // The whole reason this method exists. A write that carried any of these
    // would erase whatever the rebuild of it missed, and would move the
    // fingerprint out from under the grant that was just written.
    const { svc, updates } = make([draft()]);
    await svc.scheduleApproved('w1', 'u1', 'd1');
    for (const update of updates) {
      expect(update).not.toHaveProperty('content');
      expect(update).not.toHaveProperty('mediaItems');
      expect(update).not.toHaveProperty('targets');
      expect(update).not.toHaveProperty('platformContent');
      expect(update).not.toHaveProperty('metadata');
    }
  });

  it('records the job id, so the post can be cancelled later', async () => {
    const { svc, updates, queue } = make([draft()]);
    await svc.scheduleApproved('w1', 'u1', 'd1');
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(updates.some((u) => u.jobId === 'composer-publish-d1')).toBe(true);
  });

  it('enqueues with the delay to its own time', async () => {
    const at = new Date(Date.now() + 7_200_000);
    const { svc, queue } = make([draft({ scheduledAt: at })]);
    await svc.scheduleApproved('w1', 'u1', 'd1');
    const [, , opts] = queue.add.mock.calls[0];
    expect(opts.jobId).toBe('composer-publish-d1');
    // Within a second of the real gap: the service computes it from now().
    expect(opts.delay).toBeGreaterThan(7_200_000 - 1_000);
    expect(opts.delay).toBeLessThanOrEqual(7_200_000);
  });

  it('removes a prior job named by job_id, which would fire at the old time', async () => {
    const { svc, removed, addJob } = make([draft({ jobId: 'post-d1-123' })]);
    addJob('post-d1-123');
    await svc.scheduleApproved('w1', 'u1', 'd1');
    expect(removed).toContain('post-d1-123');
  });

  it('refuses a draft whose time has passed, and writes nothing', async () => {
    const { svc, updates, queue } = make([
      draft({ scheduledAt: new Date(Date.now() - 60_000) }),
    ]);
    await expect(svc.scheduleApproved('w1', 'u1', 'd1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(updates).toEqual([]);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('refuses a draft with no time at all, and writes nothing', async () => {
    const { svc, updates, queue } = make([draft({ scheduledAt: null })]);
    await expect(svc.scheduleApproved('w1', 'u1', 'd1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(updates).toEqual([]);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('refuses a draft with no channels, and writes nothing', async () => {
    const { svc, updates, queue } = make([draft({ targets: [] })]);
    await expect(svc.scheduleApproved('w1', 'u1', 'd1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(updates).toEqual([]);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('refuses a row that is not there', async () => {
    const { svc } = make([]);
    await expect(svc.scheduleApproved('w1', 'u1', 'd1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('refuses a row that is no longer a draft', async () => {
    // Someone else scheduled or published it between the grant and this call.
    const { svc, updates } = make([draft({ status: 'scheduled' })]);
    await expect(svc.scheduleApproved('w1', 'u1', 'd1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(updates).toEqual([]);
  });

  it('enforces the per-channel queue ceiling before writing', async () => {
    // The same ceiling schedule() enforces: this is another path to
    // status='scheduled', so skipping it here would make it bypassable.
    const { svc, postQueue, updates, queue } = make([draft()]);
    postQueue.enforceQueueLimit.mockRejectedValueOnce(
      new BadRequestException('queue full'),
    );
    await expect(svc.scheduleApproved('w1', 'u1', 'd1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(updates).toEqual([]);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('pushes the new post to connected calendars', async () => {
    const { svc, calendar } = make([draft()]);
    await svc.scheduleApproved('w1', 'u1', 'd1');
    expect(calendar.syncPost).toHaveBeenCalledWith('d1');
  });
});
