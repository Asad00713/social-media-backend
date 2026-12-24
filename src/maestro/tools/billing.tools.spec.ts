import { NotFoundException } from '@nestjs/common';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { gateTools } from './capability-gate';
import { isConfirmCard, type ConfirmCard } from './confirm';
import { policyFor } from './tool-policy';
import { createBillingTools, type BillingToolDeps } from './billing.tools';

const CTX: ToolContext = { userId: 'u1', workspaceId: 'ws-1', role: 'OWNER' };
const APPROVED: ToolContext = { ...CTX, approved: true };

function preview(code: string) {
  const upgrade = code === 'MAX';
  return {
    currentPlan: { code: 'PRO', name: 'Pro', priceCents: 4900 },
    newPlan: {
      code,
      name: upgrade ? 'Max' : 'Basic',
      priceCents: upgrade ? 9900 : 1900,
    },
    isUpgrade: upgrade,
    proratedAmountCents: 0,
    amountDueNowCents: upgrade ? 2500 : 0,
    prorationDate: null,
    effectiveDate: '2027-01-15T00:00:00.000Z',
    newLimits: {
      channelsPerWorkspace: 5,
      membersPerWorkspace: 2,
      maxWorkspaces: 1,
    },
    validationIssues: [],
    canChange: true,
  };
}

function setup() {
  const deps = {
    overview: {
      overview: jest.fn().mockResolvedValue({
        plan: { code: 'PRO', name: 'Pro', priceCents: 4900, interval: 'month' },
        status: 'active',
        renewsAt: '2027-01-15T00:00:00.000Z',
        endsAt: null,
        card: { brand: 'visa', last4: '4242' },
        billingDetails: null,
        nextInvoice: null,
        paymentFailure: null,
        usage: {},
      }),
      invoices: jest.fn().mockResolvedValue({
        invoicesUnavailable: false,
        invoices: [
          {
            id: 'in_1',
            date: '2026-12-15',
            description: 'Pro',
            amountCents: 4900,
            currency: 'usd',
            status: 'paid',
            downloadUrl: 'https://pay.stripe.com/invoice/acct_1/secret_link',
          },
        ],
      }),
      updateBillingDetails: jest.fn().mockResolvedValue(undefined),
    },
    plans: {
      getAvailablePlans: jest.fn().mockResolvedValue([]),
      previewPlanChange: jest.fn((_w: string, _u: string, code: string) =>
        Promise.resolve(preview(code)),
      ),
      changePlan: jest
        .fn()
        .mockResolvedValue({
          oldPlan: 'PRO',
          newPlan: 'BASIC',
          isUpgrade: false,
          newLimits: {},
        }),
      downgradeToFree: jest
        .fn()
        .mockResolvedValue({ oldPlan: 'PRO', newPlan: 'FREE' }),
    },
    subscription: {
      cancelSubscription: jest.fn().mockResolvedValue({ message: 'ok' }),
      resumeSubscription: jest.fn().mockResolvedValue({ message: 'ok' }),
    },
    addons: {
      getCurrentAddons: jest
        .fn()
        .mockResolvedValue([
          { addonType: 'EXTRA_CHANNEL', quantity: 3, unitPriceCents: 500 },
        ]),
      removeAddon: jest
        .fn()
        .mockResolvedValue({ message: 'ok', remainingQuantity: 2 }),
    },
    usage: { getWorkspaceUsageView: jest.fn().mockResolvedValue({}) },
  };
  const [tool] = createBillingTools(deps as unknown as BillingToolDeps);
  return { deps, tool };
}

function gated(tool: AgentToolDefinition, allowed?: string[]) {
  return gateTools([tool], {
    access: {
      assertCan: jest.fn(async (_w: string, _u: string, cap: string) => {
        if (allowed && !allowed.includes(cap)) throw new NotFoundException();
        return 'OWNER' as const;
      }),
    },
    // Off: the billing changes must card anyway.
    confirmBeforeSend: false,
  })[0].handler;
}

/** Every mock of every dep, to prove an action touched none. */
function allMocks(deps: ReturnType<typeof setup>['deps']): jest.Mock[] {
  return Object.values(deps).flatMap(
    (group) => Object.values(group) as jest.Mock[],
  );
}

const CHANGES = {
  change_plan: { planCode: 'BASIC' },
  cancel: {},
  resume: {},
  remove_addon: { addonType: 'EXTRA_CHANNEL', quantity: 1 },
  update_billing_details: {
    name: 'Acme Ltd',
    address: { country: 'gb', city: 'London' },
    taxId: 'GB123',
  },
} as const;

describe('billing policy', () => {
  const { tool } = setup();
  const p = (action: string) => policyFor(tool.policy!, { action });

  it('mirrors the REST read capabilities', () => {
    for (const a of ['get_usage', 'list_plans', 'list_addons']) {
      expect(p(a)).toEqual({ access: 'team:view', risk: 'R0' });
    }
    for (const a of ['get_overview', 'list_invoices', 'preview_plan_change']) {
      expect(p(a)).toEqual({ access: 'billing:manage', risk: 'R0' });
    }
  });

  it.each(Object.keys(CHANGES))(
    '%s is R2, always confirmed, web only, with a server card',
    (action) => {
      const policy = p(action);
      expect(policy).toMatchObject({
        access: 'billing:manage',
        risk: 'R2',
        alwaysConfirm: true,
        bridge: 'web-only',
      });
      expect(typeof (policy.confirmAsync ?? policy.confirm)).toBe('function');
    },
  );

  it.each(['upgrade', 'buy_addon', 'payment_method', 'portal'])(
    '%s writes nothing (R3 handoff)',
    (action) => {
      expect(p(action)).toEqual({ access: 'read', risk: 'R0' });
    },
  );
});

describe('billing changes do nothing without the server’s approval', () => {
  it.each(Object.entries(CHANGES))(
    '%s: a card, no service write; approved: the write',
    async (action, extra) => {
      const { tool, deps } = setup();
      const t = gated(tool);
      const writes = [
        deps.plans.changePlan,
        deps.plans.downgradeToFree,
        deps.subscription.cancelSubscription,
        deps.subscription.resumeSubscription,
        deps.addons.removeAddon,
        deps.overview.updateBillingDetails,
      ];

      const card = (await t({ action, ...extra } as never, CTX)) as ConfirmCard;
      expect(isConfirmCard(card)).toBe(true);
      expect(card.alwaysConfirm).toBe(true);
      expect(card.approval).toBe('web-only');
      // confirmed:true from the model is stripped, not obeyed.
      await t({ action, ...extra, confirmed: true } as never, CTX);
      for (const w of writes) expect(w).not.toHaveBeenCalled();

      await t({ action, ...extra } as never, APPROVED);
      expect(writes.filter((w) => w.mock.calls.length > 0)).toHaveLength(1);
    },
  );

  it('a downgrade card states both prices and the date, from the preview', async () => {
    const { tool, deps } = setup();
    const card = (await gated(tool)(
      { action: 'change_plan', planCode: 'basic' },
      CTX,
    )) as ConfirmCard;
    const text = card.questions[0].question;
    expect(deps.plans.previewPlanChange).toHaveBeenCalledWith(
      'ws-1',
      'u1',
      'BASIC',
      { quote: true },
    );
    expect(text).toContain('49.00 USD');
    expect(text).toContain('19.00 USD');
    expect(text).toContain('2027-01-15');
    expect(text).toMatch(/Downgrade from Pro/);
  });

  it('a cancel card states when it ends, and the cancel is always at period end', async () => {
    const { tool, deps } = setup();
    const card = (await gated(tool)({ action: 'cancel' }, CTX)) as ConfirmCard;
    expect(card.questions[0].question).toContain('2027-01-15');
    await gated(tool)({ action: 'cancel', reason: 'too_expensive' }, APPROVED);
    expect(deps.subscription.cancelSubscription).toHaveBeenCalledWith(
      'ws-1',
      'u1',
      true,
      'too_expensive',
    );
  });

  it('moving to Free goes through downgradeToFree, with the renewal date on the card', async () => {
    const { tool, deps } = setup();
    const card = (await gated(tool)(
      { action: 'change_plan', planCode: 'FREE' },
      CTX,
    )) as ConfirmCard;
    expect(card.questions[0].question).toContain('2027-01-15');
    await gated(tool)({ action: 'change_plan', planCode: 'FREE' }, APPROVED);
    expect(deps.plans.downgradeToFree).toHaveBeenCalledWith('ws-1', 'u1');
    expect(deps.plans.changePlan).not.toHaveBeenCalled();
  });

  it('invalid billing details are refused after approval, nothing written', async () => {
    const { tool, deps } = setup();
    const out = await gated(tool)(
      { action: 'update_billing_details', name: '', address: { country: 'X' } },
      APPROVED,
    );
    expect(out).toMatchObject({ updated: false });
    expect(deps.overview.updateBillingDetails).not.toHaveBeenCalled();
  });

  it('a role without billing:manage gets no card and no change', async () => {
    const { tool, deps } = setup();
    await expect(
      gated(tool, ['team:view'])(
        { action: 'cancel' },
        { ...CTX, role: 'ADMIN' },
      ),
    ).rejects.toThrow(/role/i);
    expect(deps.overview.overview).not.toHaveBeenCalled();
    expect(deps.subscription.cancelSubscription).not.toHaveBeenCalled();
  });
});

describe('Maestro never charges the card', () => {
  it('an upgrade is refused before a card', async () => {
    const { tool, deps } = setup();
    await expect(
      gated(tool)({ action: 'change_plan', planCode: 'MAX' }, CTX),
    ).rejects.toThrow(/upgrade/i);
    expect(deps.plans.changePlan).not.toHaveBeenCalled();
  });

  it('and even on an approved call (the handler re-checks the preview)', async () => {
    const { tool, deps } = setup();
    const out = await gated(tool)(
      { action: 'change_plan', planCode: 'MAX' },
      APPROVED,
    );
    expect(out).toMatchObject({ handoff: true, destination: 'settings-plans' });
    expect(deps.plans.changePlan).not.toHaveBeenCalled();
  });

  it.each([
    ['upgrade', 'settings-plans'],
    ['buy_addon', 'settings-billing'],
    ['payment_method', 'settings-billing'],
    ['portal', 'settings-billing'],
  ])(
    '%s only says where to go, and calls no billing service',
    async (action, destination) => {
      const { tool, deps } = setup();
      const out = await gated(tool)({ action }, APPROVED);
      expect(out).toMatchObject({ handoff: true, destination });
      for (const m of allMocks(deps)) expect(m).not.toHaveBeenCalled();
    },
  );

  it('the invoice list carries no provider link', async () => {
    const { tool } = setup();
    const out = await gated(tool)({ action: 'list_invoices' }, CTX);
    expect(JSON.stringify(out)).not.toMatch(
      /stripe\.com|downloadUrl|secret_link/,
    );
    expect(out).toMatchObject({
      invoices: [{ id: 'in_1', amount: '49.00 USD' }],
    });
  });
});
