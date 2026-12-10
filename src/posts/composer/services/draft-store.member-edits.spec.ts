/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- test doubles are loosely typed */
import { DraftStoreService } from './draft-store.service';

const WS = 'w1';

function fakeDb(existing: any[]) {
  const calls = { inserted: 0, updated: 0, deleted: 0 };
  const stamp = { createdAt: new Date(), updatedAt: new Date() };
  const db = {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => existing }) }),
    }),
    insert: () => ({
      values: (v: any) => {
        calls.inserted++;
        return { returning: async () => [{ ...v, ...stamp }] };
      },
    }),
    update: () => ({
      set: (v: any) => {
        // Discarding a draft is a soft delete (migration 0088): an UPDATE
        // setting deleted_at, not a DELETE. These tests are about who is
        // ALLOWED to discard, so they count the discard however it is spelled.
        if (v && v.deletedAt) calls.deleted++;
        else calls.updated++;
        return {
          where: () => ({
            returning: async () => [
              { id: 'd1', workspaceId: WS, ...v, ...stamp },
            ],
          }),
        };
      },
    }),
    delete: () => ({
      where: async () => {
        calls.deleted++;
      },
    }),
  };
  return { db, calls };
}

const dto = {
  draftId: 'd1',
  base: { text: 't', mediaItems: [], hashtags: [], mentions: [] },
  channels: [],
} as any;

const row = (over: any = {}) => ({
  id: 'd1',
  status: 'draft',
  createdById: 'u1',
  metadata: {},
  ...over,
});

describe("DraftStoreService: members and other people's drafts", () => {
  it('a MEMBER saves over a draft a former Viewer wrote', async () => {
    const { db, calls } = fakeDb([row({ createdById: 'former-viewer' })]);
    await new DraftStoreService(db).upsert(WS, 'u1', dto, 'MEMBER');
    expect(calls.updated).toBe(1);
  });

  it('a MEMBER still overwrites a colleague draft', async () => {
    const { db, calls } = fakeDb([row({ createdById: 'other' })]);
    await new DraftStoreService(db).upsert(WS, 'u1', dto, 'MEMBER');
    expect(calls.updated).toBe(1);
  });

  /**
   * QA #19 (decided 2026-12-10): saving a draft over a scheduled post moves
   * it back to drafts, and moving someone else's post back to drafts is an
   * approver's call. This replaces "a MEMBER still overwrites a colleague
   * row", which let a member unschedule anyone's post this way.
   */
  it("a MEMBER cannot save a colleague's scheduled post back to drafts", async () => {
    const { db, calls } = fakeDb([
      row({ createdById: 'other', status: 'scheduled' }),
    ]);
    await expect(
      new DraftStoreService(db).upsert(WS, 'u1', dto, 'MEMBER'),
    ).rejects.toMatchObject({ response: { code: 'NOT_YOUR_POST' } });
    expect(calls.updated).toBe(0);
  });

  it.each(['ADMIN', 'OWNER'] as const)(
    "a %s may save a colleague's scheduled post back to drafts",
    async (role) => {
      const { db, calls } = fakeDb([
        row({ createdById: 'other', status: 'scheduled' }),
      ]);
      await new DraftStoreService(db).upsert(WS, 'u1', dto, role);
      expect(calls.updated).toBe(1);
    },
  );

  it('a MEMBER saves their own scheduled post back to drafts', async () => {
    const { db, calls } = fakeDb([row({ status: 'scheduled' })]);
    await new DraftStoreService(db).upsert(WS, 'u1', dto, 'MEMBER');
    expect(calls.updated).toBe(1);
  });

  it('a MEMBER creates a new draft', async () => {
    const { db, calls } = fakeDb([]);
    await new DraftStoreService(db).upsert(WS, 'u1', dto, 'MEMBER');
    expect(calls.inserted).toBe(1);
  });

  /**
   * QA #19 (decided 2026-12-10): deleting a post someone else made needs
   * posts:approve (admin or owner). Replaces "a MEMBER deletes a draft a
   * former Viewer wrote" and "a MEMBER can delete any row".
   */
  it.each([
    ['a draft a former Viewer wrote', row({ createdById: 'former-viewer' })],
    [
      "a colleague's scheduled post",
      row({ createdById: 'other', status: 'scheduled' }),
    ],
  ])('a MEMBER cannot delete %s', async (_what, existing) => {
    const { db, calls } = fakeDb([existing]);
    await expect(
      new DraftStoreService(db).delete(WS, 'd1', 'u1', 'MEMBER'),
    ).rejects.toMatchObject({ response: { code: 'NOT_YOUR_POST' } });
    expect(calls.deleted).toBe(0);
  });

  it.each(['ADMIN', 'OWNER', 'SUPER_ADMIN'] as const)(
    "a %s deletes a colleague's post",
    async (role) => {
      const { db, calls } = fakeDb([
        row({ createdById: 'other', status: 'scheduled' }),
      ]);
      await new DraftStoreService(db).delete(WS, 'd1', 'u1', role);
      expect(calls.deleted).toBe(1);
    },
  );

  it('a MEMBER deletes their own post', async () => {
    const { db, calls } = fakeDb([row({ status: 'scheduled' })]);
    await new DraftStoreService(db).delete(WS, 'd1', 'u1', 'MEMBER');
    expect(calls.deleted).toBe(1);
  });

  it('an internal caller (no role) deletes any post', async () => {
    const { db, calls } = fakeDb([row({ createdById: 'other' })]);
    await new DraftStoreService(db).delete(WS, 'd1', 'u1');
    expect(calls.deleted).toBe(1);
  });
});
