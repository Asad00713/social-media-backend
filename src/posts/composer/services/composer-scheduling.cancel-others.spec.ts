/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- test doubles are loosely typed */
import { ComposerSchedulingService } from './composer-scheduling.service';

/**
 * QA #19 (decided 2026-12-10): unscheduling ("Move to drafts") a post someone
 * else made needs posts:approve (admin or owner). The composer's DELETE
 * schedule/:draftId is the same move as the planner's, so it follows the
 * same rule.
 */
function make(existing: any[]) {
  const updates: any[] = [];
  const db = {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => existing }) }),
    }),
    update: () => ({
      set: (v: any) => {
        updates.push(v);
        return { where: async () => undefined };
      },
    }),
  };
  const queue = { getJob: jest.fn(async () => null), add: jest.fn() };
  const calendar = { removePostEvent: jest.fn(async () => undefined) };
  const svc = new ComposerSchedulingService(
    db as any,
    queue as any,
    calendar as any,
    {} as any,
  );
  return { svc, updates, queue };
}

const theirs = { id: 'd1', status: 'scheduled', createdById: 'other' };

describe("ComposerSchedulingService.cancel: someone else's post", () => {
  it('refuses a MEMBER, before touching the job or the row', async () => {
    const h = make([theirs]);
    await expect(h.svc.cancel('w1', 'd1', 'u1', 'MEMBER')).rejects.toMatchObject(
      { response: { code: 'NOT_YOUR_POST' } },
    );
    expect(h.queue.getJob).not.toHaveBeenCalled();
    expect(h.updates).toEqual([]);
  });

  it.each(['ADMIN', 'OWNER', 'SUPER_ADMIN'] as const)(
    'lets a %s unschedule it',
    async (role) => {
      const h = make([theirs]);
      await expect(h.svc.cancel('w1', 'd1', 'u1', role)).resolves.toEqual({
        success: true,
      });
      expect(h.updates[0]).toMatchObject({ status: 'draft' });
    },
  );

  it('lets a MEMBER unschedule their own post', async () => {
    const h = make([{ ...theirs, createdById: 'u1' }]);
    await expect(h.svc.cancel('w1', 'd1', 'u1', 'MEMBER')).resolves.toEqual({
      success: true,
    });
  });

  it('an internal caller (no role) is not gated', async () => {
    const h = make([theirs]);
    await expect(h.svc.cancel('w1', 'd1')).resolves.toEqual({ success: true });
  });
});
