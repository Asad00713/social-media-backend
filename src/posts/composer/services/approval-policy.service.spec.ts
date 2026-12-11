/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await -- test doubles are loosely typed */
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { ApprovalPolicy } from '../../../drizzle/schema/workspace.schema';
import type { WorkspaceRole } from '../../../workspace-members/role-capabilities';
import {
  assertPolicyAllowsDirectSend,
  newApprovalRequest,
  readApproval,
} from '../../lib/draft-approval';
import {
  ApprovalPolicyService,
  lazyAuthorPolicy,
  policyCovers,
  storedApprovalMetadata,
} from './approval-policy.service';

const ROLES: WorkspaceRole[] = ['OWNER', 'ADMIN', 'MEMBER', 'GUEST'];

describe('policyCovers', () => {
  it.each<[ApprovalPolicy, boolean[]]>([
    ['members', [false, false, true, true]],
    // The OWNER is never covered (controller ruling), even under everyone.
    ['everyone', [false, true, true, true]],
    ['none', [false, false, false, false]],
  ])('%s covers OWNER, ADMIN, MEMBER, GUEST as %j', (policy, expected) => {
    expect(ROLES.map((r) => policyCovers(policy, r))).toEqual(expected);
  });

  it('never covers a platform super admin or a non-member', () => {
    for (const policy of ['none', 'members', 'everyone'] as const) {
      expect(policyCovers(policy, 'SUPER_ADMIN')).toBe(false);
      expect(policyCovers(policy, null)).toBe(false);
    }
  });
});

describe('ApprovalPolicyService.coversAuthor', () => {
  function build(policy: ApprovalPolicy | null, role: WorkspaceRole | null) {
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => (policy ? [{ approvalPolicy: policy }] : []),
          }),
        }),
      }),
    };
    const roles = { getRole: jest.fn(async () => role) };
    return { svc: new ApprovalPolicyService(db as any, roles as any), roles };
  }

  it('reads the policy and the author role', async () => {
    const { svc, roles } = build('members', 'MEMBER');
    await expect(svc.coversAuthor('ws-1', 'u-1')).resolves.toBe(true);
    expect(roles.getRole).toHaveBeenCalledWith('ws-1', 'u-1');
  });

  it('is false for an admin under members', async () => {
    await expect(
      build('members', 'ADMIN').svc.coversAuthor('ws-1', 'u-1'),
    ).resolves.toBe(false);
  });

  it('skips the role lookup under none', async () => {
    const { svc, roles } = build('none', 'MEMBER');
    await expect(svc.coversAuthor('ws-1', 'u-1')).resolves.toBe(false);
    expect(roles.getRole).not.toHaveBeenCalled();
  });

  it('is false for a workspace that does not exist', async () => {
    await expect(
      build(null, 'MEMBER').svc.coversAuthor('ws-1', 'u-1'),
    ).resolves.toBe(false);
  });

  it.each<[ApprovalPolicy, WorkspaceRole, string]>([
    [
      'members',
      'MEMBER',
      'Your workspace needs approval before posts go out. Ask an admin or the owner to launch this.',
    ],
    [
      'everyone',
      'ADMIN',
      'Your workspace needs approval before posts go out. Ask the workspace owner to launch this.',
    ],
  ])(
    'assertMayActivate under %s refuses a covered %s with the policy 403 and its own wording',
    async (policy, role, message) => {
      const err = await build(policy, role)
        .svc.assertMayActivate('ws-1', 'u-1')
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toEqual({
        statusCode: 403,
        error: 'Forbidden',
        code: 'APPROVAL_REQUIRED_BY_POLICY',
        message,
      });
    },
  );

  it('assertMayActivate lets an uncovered person through', async () => {
    await expect(
      build('members', 'ADMIN').svc.assertMayActivate('ws-1', 'u-1'),
    ).resolves.toBeUndefined();
    await expect(
      build('everyone', 'OWNER').svc.assertMayActivate('ws-1', 'u-1'),
    ).resolves.toBeUndefined();
  });
});

describe('policy approvals in metadata', () => {
  it('newApprovalRequest marks a policy request; readApproval keeps both keys', () => {
    const request = newApprovalRequest('u1', new Date(0), { byPolicy: true });
    expect(request).toMatchObject({ required: true, byPolicy: true });
    const read = readApproval({
      approval: { ...request, notifiedAt: '2026-11-17T10:00:00.000Z' },
    });
    expect(read).toMatchObject({
      byPolicy: true,
      notifiedAt: '2026-11-17T10:00:00.000Z',
    });
  });

  it('a plain request has neither key', () => {
    const read = readApproval({ approval: newApprovalRequest('u1') });
    expect(read).not.toHaveProperty('byPolicy');
    expect(read).not.toHaveProperty('notifiedAt');
  });
});

describe('assertPolicyAllowsDirectSend', () => {
  const codeOf = (fn: () => void): unknown => {
    try {
      fn();
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException);
      return ((e as BadRequestException).getResponse() as { code: string })
        .code;
    }
    return null;
  };

  it('refuses a covered author with no stored approval', () => {
    expect(codeOf(() => assertPolicyAllowsDirectSend(true, undefined))).toBe(
      'APPROVAL_REQUIRED',
    );
    expect(
      codeOf(() => assertPolicyAllowsDirectSend(true, { title: 'x' })),
    ).toBe('APPROVAL_REQUIRED');
  });

  it('lets a stored approval through to assertApprovedFor', () => {
    expect(
      codeOf(() =>
        assertPolicyAllowsDirectSend(true, {
          approval: newApprovalRequest('u1'),
        }),
      ),
    ).toBeNull();
  });

  it('never refuses an author the policy does not cover', () => {
    expect(codeOf(() => assertPolicyAllowsDirectSend(false, null))).toBeNull();
  });
});

describe('ApprovalPolicyService.isOff', () => {
  function build(policy: ApprovalPolicy | null) {
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => (policy ? [{ approvalPolicy: policy }] : []),
          }),
        }),
      }),
    };
    return new ApprovalPolicyService(db as any, {} as any);
  }

  it.each<[ApprovalPolicy | null, boolean]>([
    ['none', true],
    ['members', false],
    ['everyone', false],
    // Gone: the route guard has refused every caller before this is asked,
    // so it is not read as a switch.
    [null, false],
  ])('policy %s reads as off: %s', async (policy, off) => {
    await expect(build(policy).isOff('ws-1')).resolves.toBe(off);
  });
});

describe('ApprovalPolicyService.forAuthor', () => {
  function build(policy: ApprovalPolicy | null, role: WorkspaceRole | null) {
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => (policy ? [{ approvalPolicy: policy }] : []),
          }),
        }),
      }),
    };
    const roles = { getRole: jest.fn(async () => role) };
    return { svc: new ApprovalPolicyService(db as any, roles as any), roles };
  }

  it('answers the policy and whether it covers the author, in one policy read', async () => {
    const { svc, roles } = build('members', 'MEMBER');
    await expect(svc.forAuthor('ws-1', 'u-1')).resolves.toEqual({
      policy: 'members',
      covers: true,
    });
    expect(roles.getRole).toHaveBeenCalledTimes(1);
  });

  it('under none covers nobody and skips the role lookup', async () => {
    const { svc, roles } = build('none', 'MEMBER');
    await expect(svc.forAuthor('ws-1', 'u-1')).resolves.toEqual({
      policy: 'none',
      covers: false,
    });
    expect(roles.getRole).not.toHaveBeenCalled();
  });

  it('a workspace that is gone has no policy and covers nobody', async () => {
    await expect(
      build(null, 'MEMBER').svc.forAuthor('ws-1', 'u-1'),
    ).resolves.toEqual({ policy: null, covers: false });
  });
});

describe('lazyAuthorPolicy', () => {
  it('reads nothing until asked, then once however often it is asked', async () => {
    const service = {
      forAuthor: jest.fn(async () => ({
        policy: 'none' as const,
        covers: false,
      })),
    };
    const read = lazyAuthorPolicy(service as any, 'ws-1', 'u-1');
    expect(service.forAuthor).not.toHaveBeenCalled();
    await read();
    await read();
    expect(service.forAuthor).toHaveBeenCalledTimes(1);
    expect(service.forAuthor).toHaveBeenCalledWith('ws-1', 'u-1');
  });

  it('with no service wired, nothing is covered or switched off', async () => {
    await expect(lazyAuthorPolicy(undefined, 'ws-1', 'u-1')()).resolves.toEqual(
      { policy: null, covers: false },
    );
  });
});

describe('storedApprovalMetadata', () => {
  const withRequest = { title: 'T', approval: newApprovalRequest('u-1') };

  it('drops a stored request under none', async () => {
    const read = jest.fn(async () => ({
      policy: 'none' as const,
      covers: false,
    }));
    await expect(storedApprovalMetadata(read, withRequest)).resolves.toEqual({
      title: 'T',
    });
  });

  it('keeps it while approvals are on', async () => {
    const read = jest.fn(async () => ({
      policy: 'members' as const,
      covers: true,
    }));
    await expect(storedApprovalMetadata(read, withRequest)).resolves.toBe(
      withRequest,
    );
  });

  it('asks for no policy when the row carries no approval data', async () => {
    const read = jest.fn();
    const plain = { title: 'T' };
    await expect(storedApprovalMetadata(read, plain)).resolves.toBe(plain);
    expect(read).not.toHaveBeenCalled();
  });
});
