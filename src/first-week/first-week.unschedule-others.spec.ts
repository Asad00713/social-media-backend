/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- test doubles are loosely typed */
import { ComposerSchedulingService } from '../posts/composer/services/composer-scheduling.service';
import { FirstWeekService } from './first-week.service';

/**
 * Review of QA #19: `POST /workspaces/:ws/first-week/unschedule` reached
 * ComposerSchedulingService.cancel with no caller, so cancel treated it as
 * internal and a MEMBER could unschedule the owner's first-week posts. Here
 * the REAL cancel runs, so the gate itself is what refuses.
 */
const WS = '11111111-1111-4111-8111-111111111111';
const FUTURE = '2030-10-16T04:00:00.000Z';

const firstWeekPost = (id: string, createdById: string) => ({
  id,
  status: 'scheduled',
  createdById,
  jobId: `composer-publish-${id}`,
  content: `caption ${id}`,
  mediaItems: [{ url: 'https://img/x.jpg', type: 'image' }],
  targets: [{ channelId: '7', platform: 'facebook' }],
  scheduledAt: new Date(FUTURE),
  metadata: { source: 'first_week', firstWeekSlot: 0, suggestedAt: FUTURE },
});

function make(rows: Array<ReturnType<typeof firstWeekPost>>) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const updates: Array<Record<string, unknown>> = [];
  const removed: string[] = [];
  // cancel reads the row by id; the fake answers each read in turn.
  let reading: string[] = [];
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            const id = reading.shift();
            const row = id ? byId.get(id) : undefined;
            return row ? [row] : [];
          },
        }),
      }),
    }),
    update: () => ({
      set: (v: Record<string, unknown>) => {
        updates.push(v);
        return { where: async () => undefined };
      },
    }),
  };
  const queue = {
    getJob: jest.fn(async (id: string) => ({
      remove: jest.fn(async () => {
        removed.push(id);
      }),
    })),
  };
  const calendar = { removePostEvent: jest.fn(async () => undefined) };
  const scheduling = new ComposerSchedulingService(
    db as any,
    queue as any,
    calendar as any,
    {} as any,
  );
  const realCancel = scheduling.cancel.bind(scheduling);
  jest
    .spyOn(scheduling, 'cancel')
    .mockImplementation(async (ws, id, userId, role) => {
      reading = [id];
      return realCancel(ws, id, userId, role);
    });
  const repo = { listFirstWeekDrafts: jest.fn(async () => rows) };
  const svc = new FirstWeekService(
    repo as any,
    {} as any,
    {} as any,
    scheduling,
    {} as any,
    {} as any,
  );
  return { svc, updates, removed };
}

describe("FirstWeekService.unschedule: someone else's first-week posts", () => {
  it("a MEMBER cannot unschedule the owner's posts: skipped, job and row untouched", async () => {
    const h = make([
      firstWeekPost('owners', 'owner'),
      firstWeekPost('mine', 'member'),
    ]);
    const res = await h.svc.unschedule(
      WS,
      'member',
      ['owners', 'mine'],
      'MEMBER',
    );
    expect(res).toEqual({
      unscheduled: ['mine'],
      skipped: [{ id: 'owners', reason: 'not_your_post' }],
    });
    expect(h.removed).not.toContain('composer-publish-owners');
    expect(h.removed).toContain('composer-publish-mine');
    expect(h.updates).toHaveLength(1);
  });

  it.each(['ADMIN', 'OWNER'] as const)(
    "a %s unschedules anyone's first-week posts",
    async (role) => {
      const h = make([firstWeekPost('owners', 'owner')]);
      const res = await h.svc.unschedule(WS, 'admin', ['owners'], role);
      expect(res).toEqual({ unscheduled: ['owners'], skipped: [] });
      expect(h.updates[0]).toMatchObject({ status: 'draft' });
    },
  );
});
