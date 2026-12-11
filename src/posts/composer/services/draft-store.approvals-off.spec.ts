/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- test doubles are loosely typed */
import type { ApprovalPolicy } from '../../../drizzle/schema/workspace.schema';
import { newApprovalRequest, newRejection } from '../../lib/draft-approval';
import { DraftStoreService } from './draft-store.service';

/**
 * A composer save under policy `none` writes no approval key: a request
 * left on the draft is not carried forward (the save self-heals it), and a
 * new draft never starts with one.
 */
const WS = 'w1';

function make(existing: any[], policy: ApprovalPolicy, covers = false) {
  const written: Array<Record<string, any>> = [];
  const stamp = { createdAt: new Date(), updatedAt: new Date() };
  const db = {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => existing }) }),
    }),
    insert: () => ({
      values: (v: any) => {
        written.push(v);
        return { returning: async () => [{ ...v, ...stamp }] };
      },
    }),
    update: () => ({
      set: (v: any) => {
        written.push(v);
        return {
          where: () => ({
            returning: async () => [
              { id: 'd1', workspaceId: WS, ...v, ...stamp },
            ],
          }),
        };
      },
    }),
  };
  // Only forAuthor: a path still asking coversAuthor would throw.
  const approvalPolicy = {
    forAuthor: jest.fn(async () => ({ policy, covers })),
  };
  const svc = new DraftStoreService(
    db,
    undefined,
    undefined,
    undefined,
    approvalPolicy as any,
  );
  return { svc, written, approvalPolicy };
}

const dto = {
  draftId: 'd1',
  base: { text: 't', mediaItems: [], hashtags: [], mentions: [] },
  channels: [],
} as any;

const draft = (approval: unknown) => ({
  id: 'd1',
  status: 'draft',
  createdById: 'u1',
  metadata: { approval },
});

describe('DraftStoreService.upsert under policy none', () => {
  it.each([
    ['a request nobody answered', newApprovalRequest('u1')],
    [
      'a sent-back request',
      newRejection(newApprovalRequest('u1'), 'admin', 'Fix it'),
    ],
  ])('saving a draft carrying %s drops it', async (_l, approval) => {
    const h = make([draft(approval)], 'none');
    await h.svc.upsert(WS, 'u1', dto, 'MEMBER');
    expect(h.written).toHaveLength(1);
    expect(h.written[0].metadata).not.toHaveProperty('approval');
  });

  it('keeps the request while approvals are on (control)', async () => {
    const h = make([draft(newApprovalRequest('u1'))], 'members');
    await h.svc.upsert(WS, 'u1', dto, 'MEMBER');
    expect(h.written[0].metadata.approval).toMatchObject({
      requestedById: 'u1',
    });
  });

  it('a new draft by a covered author still starts with a request while approvals are on', async () => {
    const h = make([], 'members', true);
    await h.svc.upsert(WS, 'u1', dto, 'MEMBER');
    expect(h.written[0].metadata.approval).toMatchObject({ byPolicy: true });
  });

  it('reads no policy when saving an existing draft that carries no approval data', async () => {
    const h = make([{ ...draft(undefined), metadata: {} }], 'none');
    await h.svc.upsert(WS, 'u1', dto, 'MEMBER');
    expect(h.approvalPolicy.forAuthor).not.toHaveBeenCalled();
  });
});
