import type { SubscriptionLookupService } from '../../billing/services/subscription-lookup.service';
import type { WhatsAppLaunch } from '../../channels/whatsapp-launch';
import type { ToolContext } from '../maestro.types';
import {
  DISCORD_NOT_AVAILABLE,
  MaestroToolFeatures,
  SLACK_NOT_AVAILABLE,
  planRefusal,
} from './tool-features.service';

const WS = '11111111-1111-4111-8111-111111111111';
const CTX: ToolContext = {
  userId: 'u1',
  workspaceId: WS,
  role: 'MEMBER',
  email: 'tester@example.com',
};

const ENV_KEYS = [
  'CAMPAIGNS_ENABLED',
  'CAMPAIGNS_TESTER_EMAILS',
  'DISCORD_ENABLED',
  'DISCORD_TESTER_EMAILS',
  'SLACK_ENABLED',
] as const;

function build(opts: {
  plan?: string | null;
  lookupFails?: boolean;
  whatsappOpen?: boolean;
}) {
  const findByWorkspaceId = jest.fn(async () => {
    if (opts.lookupFails) throw new Error('db down');
    return opts.plan === null ? null : { planCode: opts.plan ?? 'FREE' };
  });
  const isEnabledFor = jest.fn(() => opts.whatsappOpen ?? false);
  const svc = new MaestroToolFeatures(
    { findByWorkspaceId } as unknown as SubscriptionLookupService,
    { isEnabledFor } as unknown as WhatsAppLaunch,
  );
  return { svc, findByWorkspaceId, isEnabledFor };
}

describe('MaestroToolFeatures', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('no features: allowed without any lookup', async () => {
    const { svc, findByWorkspaceId } = build({});
    await expect(svc.check([], CTX)).resolves.toBeNull();
    expect(findByWorkspaceId).not.toHaveBeenCalled();
  });

  describe('plan', () => {
    it.each(['BASIC', 'PRO', 'MAX', 'ENTERPRISE', 'basic'])(
      '%s includes inbox:use',
      async (plan) => {
        const { svc, findByWorkspaceId } = build({ plan });
        await expect(
          svc.check([{ plan: 'inbox:use' }], CTX),
        ).resolves.toBeNull();
        expect(findByWorkspaceId).toHaveBeenCalledWith(WS);
      },
    );

    it('FREE is refused with the upgrade sentence', async () => {
      const { svc } = build({ plan: 'FREE' });
      const out = await svc.check([{ plan: 'inbox:use' }], CTX);
      expect(out).toBe(planRefusal('inbox:use'));
      expect(out).toMatch(
        /Basic plan or higher\. You can upgrade from Billing\./,
      );
    });

    it('no subscription row is FREE (fails closed)', async () => {
      const { svc } = build({ plan: null });
      await expect(svc.check([{ plan: 'inbox:use' }], CTX)).resolves.toBe(
        planRefusal('inbox:use'),
      );
    });

    it('an unknown plan code is FREE (fails closed)', async () => {
      const { svc } = build({ plan: 'GOLD' });
      await expect(svc.check([{ plan: 'inbox:use' }], CTX)).resolves.toBe(
        planRefusal('inbox:use'),
      );
    });

    it('a lookup that throws fails OPEN', async () => {
      const { svc } = build({ lookupFails: true });
      await expect(svc.check([{ plan: 'inbox:use' }], CTX)).resolves.toBeNull();
    });

    it('a super admin is exempt and never looked up', async () => {
      const { svc, findByWorkspaceId } = build({ plan: 'FREE' });
      await expect(
        svc.check([{ plan: 'maestro:use' }], { ...CTX, role: 'SUPER_ADMIN' }),
      ).resolves.toBeNull();
      expect(findByWorkspaceId).not.toHaveBeenCalled();
    });

    it('names the first feature the plan lacks', async () => {
      const { svc } = build({ plan: 'BASIC' });
      await expect(
        svc.check([{ plan: 'inbox:use' }, { plan: 'insights:export' }], CTX),
      ).resolves.toBe(planRefusal('insights:export'));
    });

    it('looks the plan up once for several plan features', async () => {
      const { svc, findByWorkspaceId } = build({ plan: 'PRO' });
      await svc.check(
        [{ plan: 'inbox:use' }, { plan: 'insights:export' }],
        CTX,
      );
      expect(findByWorkspaceId).toHaveBeenCalledTimes(1);
    });
  });

  describe('launch', () => {
    it('whatsapp asks WhatsAppLaunch with the caller email', async () => {
      const closed = build({ whatsappOpen: false });
      await expect(
        closed.svc.check([{ launch: 'whatsapp' }], CTX),
      ).resolves.toBe('WhatsApp is coming soon.');
      expect(closed.isEnabledFor).toHaveBeenCalledWith('tester@example.com');

      const open = build({ whatsappOpen: true });
      await expect(
        open.svc.check([{ launch: 'whatsapp' }], CTX),
      ).resolves.toBeNull();
    });

    it('campaigns: closed by default, open for a listed tester or globally', async () => {
      const { svc } = build({});
      await expect(svc.check([{ launch: 'campaigns' }], CTX)).resolves.toBe(
        'Campaigns is coming soon.',
      );
      process.env.CAMPAIGNS_TESTER_EMAILS = ' Tester@Example.com ';
      await expect(
        svc.check([{ launch: 'campaigns' }], CTX),
      ).resolves.toBeNull();
      await expect(
        svc.check([{ launch: 'campaigns' }], { ...CTX, email: undefined }),
      ).resolves.toBe('Campaigns is coming soon.');
      delete process.env.CAMPAIGNS_TESTER_EMAILS;
      process.env.CAMPAIGNS_ENABLED = 'true';
      await expect(
        svc.check([{ launch: 'campaigns' }], { ...CTX, email: undefined }),
      ).resolves.toBeNull();
    });

    it('discord: closed by default, open for a listed tester', async () => {
      const { svc } = build({});
      await expect(svc.check([{ launch: 'discord' }], CTX)).resolves.toBe(
        DISCORD_NOT_AVAILABLE,
      );
      process.env.DISCORD_TESTER_EMAILS = 'tester@example.com';
      await expect(svc.check([{ launch: 'discord' }], CTX)).resolves.toBeNull();
    });

    it('slack: refused unless SLACK_ENABLED is exactly "true"', async () => {
      const { svc } = build({});
      await expect(svc.check([{ launch: 'slack' }], CTX)).resolves.toBe(
        SLACK_NOT_AVAILABLE,
      );
      process.env.SLACK_ENABLED = 'TRUE';
      await expect(svc.check([{ launch: 'slack' }], CTX)).resolves.toBe(
        SLACK_NOT_AVAILABLE,
      );
      process.env.SLACK_ENABLED = 'true';
      await expect(svc.check([{ launch: 'slack' }], CTX)).resolves.toBeNull();
    });

    it('a super admin gets no launch bypass', async () => {
      const { svc } = build({ plan: 'MAX' });
      await expect(
        svc.check([{ launch: 'campaigns' }], { ...CTX, role: 'SUPER_ADMIN' }),
      ).resolves.toBe('Campaigns is coming soon.');
    });

    it('a closed launch refuses before the plan is looked up', async () => {
      const { svc, findByWorkspaceId } = build({ plan: 'MAX' });
      await expect(
        svc.check([{ plan: 'inbox:use' }, { launch: 'slack' }], CTX),
      ).resolves.toBe(SLACK_NOT_AVAILABLE);
      expect(findByWorkspaceId).not.toHaveBeenCalled();
    });
  });
});
