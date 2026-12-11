/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/require-await, @typescript-eslint/no-unsafe-return -- test doubles are loosely typed */
import { ForbiddenException } from '@nestjs/common';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { posts } from '../../../drizzle/schema/posts.schema';
import { users } from '../../../drizzle/schema/users.schema';
import {
  workspace,
  type ApprovalPolicy,
} from '../../../drizzle/schema/workspace.schema';
import type { WorkspaceRole } from '../../../workspace-members/role-capabilities';
import { ApprovalPolicyService } from './approval-policy.service';
import { DraftApprovalService } from './draft-approval.service';

/**
 * Policy `none` (Planable's "None"): approvals do not exist in the workspace,
 * for anyone. Nobody can ask, approve or send back, and the per-draft view
 * reads as "not required" whatever the row still carries.
 *
 * The policy is read by the real ApprovalPolicyService over the fake
 * database, so these go through the same read the app makes.
 */
const WS = '11111111-1111-4111-8111-111111111111';
const POST = '22222222-2222-4222-8222-222222222222';
const AUTHOR = 'u-author';
const ADMIN = 'u-admin';

const OFF_VIEW = {
  required: false,
  state: 'none',
  requestedBy: null,
  requestedAt: null,
  approvedBy: null,
  approvedAt: null,
  rejectedBy: null,
  rejectedAt: null,
  rejectionReason: null,
  canApprove: false,
  canReject: false,
  canTurnOff: false,
  canRequest: false,
  scheduled: false,
};

/**
 * The approval JSON an UPDATE's `metadata` SQL carries, or null when it only
 * removes the key. The service passes it as one JSON string parameter.
 */
function approvalWrittenBy(metadata: unknown): Record<string, any> | null {
  const walk = (node: any): Record<string, any> | null => {
    if (typeof node === 'string' && node.startsWith('{"required":true')) {
      return JSON.parse(node);
    }
    const chunks = node?.queryChunks ?? node?.value;
    for (const child of Array.isArray(chunks) ? chunks : []) {
      const found = walk(child);
      if (found) return found;
    }
    return null;
  };
  return walk(metadata);
}

function setup(
  policy: ApprovalPolicy,
  opts: {
    approval?: Record<string, unknown> | null;
    role?: WorkspaceRole;
  } = {},
) {
  const row: Record<string, any> = {
    id: POST,
    status: 'draft',
    createdById: AUTHOR,
    content: 'Summer menu is here',
    mediaItems: [],
    platformContent: {},
    targets: [{ channelId: '7', platform: 'instagram' }],
    metadata: opts.approval ? { approval: opts.approval } : {},
    scheduledAt: null,
    versionMicros: '1',
  };
  const tables = new Map<unknown, unknown[]>([
    [posts, [row]],
    [users, [{ id: AUTHOR, name: 'Ali Raza', email: 'ali@example.test' }]],
    [workspace, [{ approvalPolicy: policy }]],
  ]);
  const select = () => ({
    from: (table: unknown) => {
      const chain: any = {
        where: () => chain,
        limit: () => chain,
        then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
          Promise.resolve(tables.get(table) ?? []).then(ok, bad),
      };
      return chain;
    },
  });
  const writes: Array<Record<string, unknown>> = [];
  const wheres: SQL[] = [];
  const history: Array<Record<string, unknown>> = [];
  const tx = {
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: (w: SQL) => ({
          returning: async () => {
            writes.push(values);
            wheres.push(w);
            // The write lands on the row, so the next read sees it.
            const approval = approvalWrittenBy(values.metadata);
            if (approval) row.metadata = { ...row.metadata, approval };
            else delete row.metadata.approval;
            return [{ id: POST }];
          },
        }),
      }),
    }),
    insert: () => ({
      values: async (v: Record<string, unknown>) => {
        history.push(v);
      },
    }),
  };
  const transaction = jest.fn(async (fn: (t: unknown) => unknown) => fn(tx));
  const db = { select, transaction };
  const roles = { getRole: jest.fn(async () => opts.role ?? 'MEMBER') };
  const realtime = { emit: jest.fn() };
  const service = new DraftApprovalService(
    db as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    new ApprovalPolicyService(db as any, roles as any),
    undefined,
    realtime as any,
  );
  // The fan-out is not the unit here; it must simply never start.
  const notifyApprovers = jest
    .spyOn(service as any, 'notifyApprovers')
    .mockResolvedValue(undefined);
  return {
    service,
    row,
    writes,
    wheres,
    history,
    transaction,
    realtime,
    notifyApprovers,
  };
}

const PENDING = {
  required: true,
  requestedById: AUTHOR,
  requestedAt: '2026-12-01T09:00:00.000Z',
  byPolicy: true,
};

/** The 403 body a call answered, or a failure if it did not refuse. */
async function refusalOf(call: Promise<unknown>) {
  try {
    await call;
  } catch (err) {
    expect(err).toBeInstanceOf(ForbiddenException);
    return (err as ForbiddenException).getResponse();
  }
  throw new Error('expected a 403');
}

const APPROVALS_OFF_BODY = {
  statusCode: 403,
  error: 'Forbidden',
  code: 'APPROVALS_OFF',
  message: 'Approvals are off in this workspace.',
};

describe('DraftApprovalService under policy none', () => {
  it.each([
    [AUTHOR, 'MEMBER'],
    [ADMIN, 'ADMIN'],
  ] as const)(
    'refuses to switch approval on (%s as %s) with APPROVALS_OFF, writing nothing',
    async (userId, role) => {
      const h = setup('none');
      await expect(
        refusalOf(h.service.setRequired(WS, POST, userId, role, true)),
      ).resolves.toEqual(APPROVALS_OFF_BODY);
      expect(h.transaction).not.toHaveBeenCalled();
      expect(h.history).toEqual([]);
      expect(h.notifyApprovers).not.toHaveBeenCalled();
      expect(h.realtime.emit).not.toHaveBeenCalled();
    },
  );

  it('refuses to approve or send back with APPROVALS_OFF, writing nothing', async () => {
    const h = setup('none', { approval: PENDING });
    await expect(
      refusalOf(h.service.approve(WS, POST, ADMIN, 'ADMIN')),
    ).resolves.toEqual(APPROVALS_OFF_BODY);
    await expect(
      refusalOf(h.service.reject(WS, POST, ADMIN, 'ADMIN', 'Fix it')),
    ).resolves.toEqual(APPROVALS_OFF_BODY);
    expect(h.transaction).not.toHaveBeenCalled();
  });

  it('reads as not required, whatever the row still carries', async () => {
    const h = setup('none', {
      approval: {
        ...PENDING,
        rejectedById: ADMIN,
        rejectedAt: '2026-12-01T10:00:00.000Z',
        rejectionReason: 'Fix it',
      },
    });
    for (const [userId, role] of [
      [AUTHOR, 'MEMBER'],
      [ADMIN, 'ADMIN'],
      [ADMIN, 'OWNER'],
    ] as const) {
      await expect(h.service.get(WS, POST, userId, role)).resolves.toEqual(
        OFF_VIEW,
      );
    }
  });

  it('offers no "Send for approval" on a draft with no request', async () => {
    const h = setup('none');
    // Under a policy that is on, the author is offered it (canRequest).
    await expect(h.service.get(WS, POST, AUTHOR, 'MEMBER')).resolves.toEqual(
      OFF_VIEW,
    );
  });

  it('tells nobody about a sent-back post, and announces nothing', async () => {
    // A send-back cannot happen under none any more; this is the last line
    // if anything still asks.
    const h = setup('none', { approval: PENDING });
    await h.service.notifySentBack(WS, POST);
    expect(h.notifyApprovers).not.toHaveBeenCalled();
    expect(h.realtime.emit).not.toHaveBeenCalled();
  });

  it('lets an approver clear a request left behind, and answers the off view', async () => {
    // A save that read the row just before the switch can write a request
    // back. Switching it off still works, so nothing stays blocked.
    const h = setup('none', { approval: PENDING });
    const view = await h.service.setRequired(WS, POST, ADMIN, 'ADMIN', false);
    expect(h.history).toEqual([
      expect.objectContaining({ action: 'approval_cleared', postId: POST }),
    ]);
    expect(view).toEqual(OFF_VIEW);
  });
});

describe('DraftApprovalService under a policy that is on', () => {
  it('still tells the approvers about a sent-back post', async () => {
    const h = setup('members', { approval: PENDING });
    await h.service.notifySentBack(WS, POST);
    expect(h.notifyApprovers).toHaveBeenCalledTimes(1);
  });

  it.each(['members', 'everyone'] as const)(
    'under %s the author still asks, and the view says so',
    async (policy) => {
      const h = setup(policy);
      const view = await h.service.setRequired(
        WS,
        POST,
        AUTHOR,
        'MEMBER',
        true,
      );
      expect(h.history).toEqual([
        expect.objectContaining({ action: 'approval_requested' }),
      ]);
      expect(h.notifyApprovers).toHaveBeenCalled();
      expect(view.required).toBe(true);
      expect(view.state).toBe('pending');
    },
  );
});

describe('approve and reject claim only a row that still carries the request', () => {
  // Switching the policy to none clears the key without touching
  // updated_at (clearing is not an edit). An approve or reject that read the
  // row before the switch would still match on updated_at alone and write
  // the key back; the claim also requires the key to be there.
  const claimSql = (w: SQL) => new PgDialect().sqlToQuery(w).sql;

  it('approve', async () => {
    const h = setup('members', { approval: PENDING });
    await h.service.approve(WS, POST, ADMIN, 'ADMIN');
    expect(h.wheres).toHaveLength(1);
    expect(claimSql(h.wheres[0])).toContain(`"posts"."metadata" ? 'approval'`);
  });

  it('reject', async () => {
    const h = setup('members', { approval: PENDING });
    await h.service.reject(WS, POST, ADMIN, 'ADMIN', 'Fix it');
    expect(h.wheres).toHaveLength(1);
    expect(claimSql(h.wheres[0])).toContain(`"posts"."metadata" ? 'approval'`);
  });
});
