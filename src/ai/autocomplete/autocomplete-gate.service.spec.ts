import { NotFoundException } from '@nestjs/common';
import { AutocompleteGateService } from './autocomplete-gate.service';
import type { WorkspaceAccessService } from '../../workspace-members/workspace-access.service';
import type { MaestroLaunch } from '../../maestro/maestro-launch';
import type { SubscriptionLookupService } from '../../billing/services/subscription-lookup.service';

const WS = '22222222-2222-4222-8222-222222222222';
const caller = { userId: 'u1', email: 'a@example.test' };

function setup(
  opts: {
    role?: string;
    launchOpen?: boolean;
    plan?: string | null;
    lookupThrows?: boolean;
  } = {},
) {
  const access = {
    assertCan: jest.fn().mockResolvedValue(opts.role ?? 'MEMBER'),
  };
  const launch = { isEnabledFor: jest.fn().mockReturnValue(!!opts.launchOpen) };
  const lookup = {
    findByWorkspaceId: opts.lookupThrows
      ? jest.fn().mockRejectedValue(new Error('db down'))
      : jest
          .fn()
          .mockResolvedValue(
            opts.plan === null ? null : { planCode: opts.plan ?? 'BASIC' },
          ),
  };
  const gate = new AutocompleteGateService(
    access as unknown as WorkspaceAccessService,
    launch as unknown as MaestroLaunch,
    lookup as unknown as SubscriptionLookupService,
  );
  return { gate, access, launch, lookup };
}

describe('AutocompleteGateService', () => {
  describe('membership and role (same capability as the feature)', () => {
    it.each([
      ['maestro', 'posts:draft'],
      ['composer', 'posts:draft'],
      ['inbox', 'inbox:reply'],
    ] as const)('%s asks for %s in that workspace', async (surface, cap) => {
      const { gate, access } = setup({ launchOpen: true });
      await gate.allows(surface, WS, caller);
      expect(access.assertCan).toHaveBeenCalledWith(WS, 'u1', cap);
    });

    it('a stranger is refused with the 404 of WorkspaceAccessService', async () => {
      const { gate, access } = setup();
      access.assertCan.mockRejectedValue(new NotFoundException('Not found'));
      await expect(gate.allows('composer', WS, caller)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('maestro', () => {
    it('is closed while Maestro is not launched for this person', async () => {
      const { gate, launch } = setup({ launchOpen: false });
      expect(await gate.allows('maestro', WS, caller)).toBe(false);
      expect(launch.isEnabledFor).toHaveBeenCalledWith('a@example.test');
    });

    it('is open when Maestro is launched for this person, on any plan', async () => {
      const { gate, lookup } = setup({ launchOpen: true, plan: 'FREE' });
      expect(await gate.allows('maestro', WS, caller)).toBe(true);
      expect(lookup.findByWorkspaceId).not.toHaveBeenCalled();
    });
  });

  describe('composer (AI writing is live on every plan)', () => {
    it('is open on FREE, whatever the Maestro launch says', async () => {
      const { gate, launch, lookup } = setup({
        launchOpen: false,
        plan: 'FREE',
      });
      expect(await gate.allows('composer', WS, caller)).toBe(true);
      expect(launch.isEnabledFor).not.toHaveBeenCalled();
      expect(lookup.findByWorkspaceId).not.toHaveBeenCalled();
    });
  });

  describe('inbox (inbox:use + inbox:ai-reply, both Basic)', () => {
    it.each(['FREE', 'garbage'])('is closed on %p', async (plan) => {
      const { gate } = setup({ plan });
      expect(await gate.allows('inbox', WS, caller)).toBe(false);
    });

    it('is closed with no subscription at all (FREE)', async () => {
      const { gate } = setup({ plan: null });
      expect(await gate.allows('inbox', WS, caller)).toBe(false);
    });

    it.each(['BASIC', 'PRO', 'MAX', 'ENTERPRISE'])(
      'is open on %p, without the Maestro launch',
      async (plan) => {
        const { gate, launch } = setup({ plan, launchOpen: false });
        expect(await gate.allows('inbox', WS, caller)).toBe(true);
        expect(launch.isEnabledFor).not.toHaveBeenCalled();
      },
    );

    it('a super admin is exempt from the plan, as in PlanFeatureGuard', async () => {
      const { gate, lookup } = setup({ role: 'SUPER_ADMIN', plan: 'FREE' });
      expect(await gate.allows('inbox', WS, caller)).toBe(true);
      expect(lookup.findByWorkspaceId).not.toHaveBeenCalled();
    });

    it('a plan lookup that throws fails open, as in PlanFeatureGuard', async () => {
      const { gate } = setup({ lookupThrows: true });
      expect(await gate.allows('inbox', WS, caller)).toBe(true);
    });
  });
});
