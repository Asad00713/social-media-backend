/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- test doubles are loosely typed */
import { getTableName } from 'drizzle-orm';
import type { ApprovalPolicy } from '../../drizzle/schema/workspace.schema';
import { newApprovalRequest } from '../lib/draft-approval';
import { PostDraftsService } from './post-drafts.service';

/**
 * "Copy to a new draft" of a post that still carries an approval request:
 * the copy gets its own request while approvals are on, and none under
 * policy `none`. The policy is read only when the source carries one.
 */
const WS = 'ws-1';

function make(metadata: Record<string, unknown>, policy: ApprovalPolicy) {
  const inserted: Array<Record<string, any>> = [];
  const reads: string[] = [];
  const source = {
    id: 'p1',
    workspaceId: WS,
    createdById: 'author',
    status: 'draft',
    content: 'caption',
    mediaItems: [],
    platformContent: {},
    targets: [],
    metadata,
  };
  const db: any = {
    select: () => ({
      from: (table: any) => {
        const name = getTableName(table);
        reads.push(name);
        const rows =
          name === 'posts'
            ? [source]
            : name === 'workspace'
              ? [{ approvalPolicy: policy }]
              : [];
        const chain: any = {
          where: () => chain,
          limit: () => chain,
          then: (ok: (v: unknown) => unknown) => Promise.resolve(rows).then(ok),
        };
        return chain;
      },
    }),
    insert: () => ({
      values: (v: Record<string, any>) => {
        inserted.push(v);
        return { returning: () => Promise.resolve([{ id: 'p-copy' }]) };
      },
    }),
  };
  const planner = { getOne: jest.fn().mockResolvedValue({ id: 'p-copy' }) };
  const svc = new PostDraftsService(db, planner as any, {} as any);
  return { svc, inserted, reads };
}

describe('PostDraftsService.duplicate and approvals', () => {
  it('under policy none, a copy of a post carrying a request carries none', async () => {
    const h = make({ approval: newApprovalRequest('author') }, 'none');
    await h.svc.duplicate(WS, 'p1', 'copier');
    expect(h.inserted).toHaveLength(1);
    expect(h.inserted[0].metadata).not.toHaveProperty('approval');
  });

  it('while approvals are on, the copy asks again in the copier name', async () => {
    const h = make({ approval: newApprovalRequest('author') }, 'members');
    await h.svc.duplicate(WS, 'p1', 'copier');
    expect(h.inserted[0].metadata.approval).toMatchObject({
      required: true,
      requestedById: 'copier',
    });
  });

  it('reads no policy for a source without approval data', async () => {
    const h = make({ title: 'T' }, 'none');
    await h.svc.duplicate(WS, 'p1', 'copier');
    expect(h.reads).not.toContain('workspace');
  });
});
