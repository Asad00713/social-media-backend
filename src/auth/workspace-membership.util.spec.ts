import {
  approvalsActive,
  mergeWorkspacesWithRoles,
} from './workspace-membership.util';

const ws = (id: string, name = id) =>
  ({ id, name, slug: name, ownerId: 'o', createdAt: new Date(), updatedAt: new Date() }) as any;

describe('mergeWorkspacesWithRoles', () => {
  it('tags owned as OWNER and members by their invitation role, owner wins on overlap', () => {
    const owned = [ws('a')];
    const memberships = [
      { workspace: ws('b'), role: 'MEMBER' as const },
      { workspace: ws('a'), role: 'ADMIN' as const }, // overlap with owned
    ];
    const out = mergeWorkspacesWithRoles(owned, memberships);
    expect(out.map((w) => [w.id, w.role])).toEqual([
      ['a', 'OWNER'],
      ['b', 'MEMBER'],
    ]);
  });
});

describe('approvalsActive', () => {
  it('is on only when the policy is on and someone besides the owner has joined', () => {
    expect(approvalsActive('members', 1)).toBe(true);
    expect(approvalsActive('everyone', 4)).toBe(true);
  });

  it('is off while the owner is alone, whatever the policy says', () => {
    expect(approvalsActive('members', 0)).toBe(false);
    expect(approvalsActive('everyone', 0)).toBe(false);
  });

  it('is off when the policy is off, however many people joined', () => {
    expect(approvalsActive('none', 0)).toBe(false);
    expect(approvalsActive('none', 7)).toBe(false);
  });
});
