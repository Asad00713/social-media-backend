import { z } from 'zod';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { ConfirmText, ToolPolicy } from './tool-policy';
import type { BillingOverviewService } from '../../billing/services/billing-overview.service';
import type { PlanChangeService } from '../../billing/services/plan-change.service';
import type { SubscriptionService } from '../../billing/services/subscription.service';
import type { AddonService } from '../../billing/services/addon.service';
import type { UsageService } from '../../billing/services/usage.service';
import {
  ADDON_TYPES,
  CANCEL_REASONS,
  type AddonTypeDto,
  type CancelReason,
} from '../../billing/dto/billing.dto';
import { UpdateBillingDetailsDto } from '../../billing/dto/billing-details.dto';
import {
  day,
  handoff,
  money,
  str,
  transformed,
  validationErrors,
} from './settings-tool-helpers';

/**
 * The workspace's plan and billing.
 *
 * Mirrors the billing routes' capabilities: usage, plans and add-ons are
 * `team:view`; the overview, invoices, the plan-change preview and every
 * change are `billing:manage` (the owner). Pause and resume are user routes
 * on the caller's own subscription; Maestro holds them to `billing:manage`
 * too, so only the owner of THIS workspace can move its billing.
 *
 * Every change — a downgrade, moving to Free, cancelling, resuming, removing
 * an add-on, the invoice details — is R2, always confirmed, approved in the
 * web app only. Its card is written by the SERVER from the service's own
 * figures (the preview's price and effective date, the overview's renewal
 * date), never from the model's args.
 *
 * R3 — Maestro never charges the card: an upgrade, a new add-on, checkout,
 * a payment method and the provider's portal are a link to the Plans dialog
 * (`settings-plans`, `?plans=compare`) or the billing page. A plan change the
 * preview reports as an upgrade is refused with that link, card or no card.
 */

export interface BillingToolDeps {
  overview: Pick<
    BillingOverviewService,
    'overview' | 'invoices' | 'updateBillingDetails'
  >;
  plans: Pick<
    PlanChangeService,
    'getAvailablePlans' | 'previewPlanChange' | 'changePlan' | 'downgradeToFree'
  >;
  subscription: Pick<
    SubscriptionService,
    'cancelSubscription' | 'resumeSubscription'
  >;
  addons: Pick<AddonService, 'getCurrentAddons' | 'removeAddon'>;
  usage: Pick<UsageService, 'getWorkspaceUsageView'>;
}

export const BILLING_ACTIONS = [
  'get_overview',
  'get_usage',
  'list_plans',
  'list_addons',
  'list_invoices',
  'preview_plan_change',
  'change_plan',
  'cancel',
  'resume',
  'remove_addon',
  'update_billing_details',
  // R3: answered with where to go.
  'upgrade',
  'buy_addon',
  'payment_method',
  'portal',
] as const;
type BillingAction = (typeof BILLING_ACTIONS)[number];

const ADDON_LABEL: Record<string, string> = {
  EXTRA_CHANNEL: 'extra channel',
  EXTRA_MEMBER: 'extra member seat',
  EXTRA_WORKSPACE: 'extra workspace',
};

const UPGRADE_REFUSAL =
  'That is an upgrade, which charges the card. Maestro never does that.';

const ALWAYS = {
  access: 'billing:manage',
  risk: 'R2',
  alwaysConfirm: true,
  bridge: 'web-only',
} as const;

/** The card text for each billing change. Exported for the spec. */
export function billingCards(deps: BillingToolDeps) {
  return {
    changePlan: async (
      a: Record<string, unknown>,
      ctx: ToolContext,
    ): Promise<ConfirmText> => {
      const code = str(a.planCode).toUpperCase();
      if (!code)
        throw new Error('Give the planCode to move to (from list_plans).');
      if (code === 'FREE') {
        const o = await deps.overview.overview(ctx.workspaceId);
        const when = day(o.renewsAt, 'the end of the billing period');
        return {
          summary: `Move from ${o.plan.name} to Free on ${when}. Until then nothing changes; after it, Free limits apply and channels or members over them are locked.`,
          yesLabel: 'Yes, move to Free',
        };
      }
      const p = await deps.plans.previewPlanChange(
        ctx.workspaceId,
        ctx.userId,
        code,
        { quote: true },
      );
      if (p.isUpgrade)
        throw new Error(
          `${UPGRADE_REFUSAL} Open the Plans dialog (navigate_to settings-plans).`,
        );
      if (!p.canChange) {
        throw new Error(
          `This plan change is blocked: ${p.validationIssues.join('; ') || 'not allowed'}.`,
        );
      }
      return {
        summary:
          `Downgrade from ${p.currentPlan.name} (${money(p.currentPlan.priceCents)}/month) to ${p.newPlan.name} (${money(p.newPlan.priceCents)}/month), ` +
          `starting ${day(p.effectiveDate, 'at renewal')}. New limits: ${p.newLimits.channelsPerWorkspace} channels and ${p.newLimits.membersPerWorkspace} members per workspace, ${p.newLimits.maxWorkspaces} workspaces.`,
        yesLabel: `Yes, downgrade to ${p.newPlan.name}`,
      };
    },
    cancel: async (
      _a: Record<string, unknown>,
      ctx: ToolContext,
    ): Promise<ConfirmText> => {
      const o = await deps.overview.overview(ctx.workspaceId);
      const when = day(o.renewsAt ?? o.endsAt, 'the end of the billing period');
      return {
        summary: `Cancel ${o.plan.name} (${money(o.plan.priceCents)}/${o.plan.interval}). It stays active until ${when}, then the account moves to Free and is not charged again.`,
        yesLabel: 'Yes, cancel the plan',
      };
    },
    resume: async (
      _a: Record<string, unknown>,
      ctx: ToolContext,
    ): Promise<ConfirmText> => {
      const o = await deps.overview.overview(ctx.workspaceId);
      return {
        summary: `Resume billing for ${o.plan.name}: ${money(o.plan.priceCents)}/${o.plan.interval} is charged again from now, and the plan's limits come back.`,
        yesLabel: 'Yes, resume billing',
      };
    },
    removeAddon: async (
      a: Record<string, unknown>,
      ctx: ToolContext,
    ): Promise<ConfirmText> => {
      const type = str(a.addonType) as AddonTypeDto;
      const current = (await deps.addons.getCurrentAddons(
        ctx.workspaceId,
      )) as Array<{
        addonType: string;
        quantity: number;
        unitPriceCents: number;
      }>;
      const held = current.find((x) => x.addonType === type);
      if (!held)
        throw new Error(
          `This workspace has no ${ADDON_LABEL[type] ?? type} add-on.`,
        );
      const qty =
        typeof a.quantity === 'number' && a.quantity > 0
          ? Math.min(a.quantity, held.quantity)
          : held.quantity;
      return {
        summary: `Remove ${qty} × ${ADDON_LABEL[type] ?? type} (${money(held.unitPriceCents * qty)}/month less). ${held.quantity - qty} stay. Anything over the new limit is locked.`,
        yesLabel: 'Yes, remove it',
      };
    },
    updateBillingDetails: (a: Record<string, unknown>): ConfirmText => {
      const addr = (a.address ?? {}) as Record<string, unknown>;
      const lines = [
        addr.line1,
        addr.line2,
        addr.city,
        addr.state,
        addr.postalCode,
        addr.country,
      ]
        .filter((x) => typeof x === 'string' && x.trim())
        .join(', ');
      return {
        summary: `Change the details printed on invoices to: ${str(a.name)}${lines ? `, ${lines}` : ''}${str(a.taxId) ? `, tax ID ${str(a.taxId)}` : ''}.`,
        yesLabel: 'Yes, update billing details',
      };
    },
  };
}

export function billingPolicy(
  deps: BillingToolDeps,
): (args: Record<string, unknown>) => ToolPolicy {
  const cards = billingCards(deps);
  return (args) => {
    switch (args.action as BillingAction) {
      case 'get_usage':
      case 'list_plans':
      case 'list_addons':
        return { access: 'team:view', risk: 'R0' };
      case 'get_overview':
      case 'list_invoices':
      case 'preview_plan_change':
        return { access: 'billing:manage', risk: 'R0' };
      case 'change_plan':
        return { ...ALWAYS, confirm: cards.changePlan };
      case 'cancel':
        return { ...ALWAYS, confirm: cards.cancel };
      case 'resume':
        return { ...ALWAYS, confirm: cards.resume };
      case 'remove_addon':
        return { ...ALWAYS, confirm: cards.removeAddon };
      case 'update_billing_details':
        return { ...ALWAYS, confirm: cards.updateBillingDetails };
      case 'upgrade':
      case 'buy_addon':
      case 'payment_method':
      case 'portal':
        return { access: 'read', risk: 'R0' };
      default:
        return { access: 'billing:manage', risk: 'R2' };
    }
  };
}

function overviewView(
  o: Awaited<ReturnType<BillingOverviewService['overview']>>,
) {
  return {
    plan: {
      code: o.plan.code,
      name: o.plan.name,
      price: money(o.plan.priceCents),
      interval: o.plan.interval,
    },
    status: o.status,
    renewsAt: o.renewsAt,
    endsAt: o.endsAt,
    card: o.card ? { brand: o.card.brand, last4: o.card.last4 } : null,
    billingDetails: o.billingDetails,
    paymentFailure: o.paymentFailure,
    nextInvoice: o.nextInvoice
      ? {
          amount: money(o.nextInvoice.amountCents, o.nextInvoice.currency),
          date: o.nextInvoice.date,
        }
      : null,
    usage: o.usage,
  };
}

export function createBillingTools(
  deps: BillingToolDeps,
): AgentToolDefinition[] {
  async function changePlan(args: Record<string, unknown>, ctx: ToolContext) {
    const code = str(args.planCode).toUpperCase();
    if (code === 'FREE') {
      const r = await deps.plans.downgradeToFree(ctx.workspaceId, ctx.userId);
      return { changed: true, from: r.oldPlan, to: r.newPlan };
    }
    // Re-checked after approval: never charge the card, whatever the card said.
    const p = await deps.plans.previewPlanChange(
      ctx.workspaceId,
      ctx.userId,
      code,
    );
    if (p.isUpgrade) return handoff('settings-plans', UPGRADE_REFUSAL);
    const r = await deps.plans.changePlan(ctx.workspaceId, ctx.userId, code);
    return {
      changed: true,
      from: r.oldPlan,
      to: r.newPlan,
      startsAt: p.effectiveDate,
      newLimits: r.newLimits,
    };
  }

  async function updateDetails(
    args: Record<string, unknown>,
    ctx: ToolContext,
  ) {
    const body = {
      name: args.name,
      address: args.address,
      taxId: args.taxId ?? null,
    };
    const problems = await validationErrors(UpdateBillingDetailsDto, body);
    if (problems.length)
      return { updated: false, message: problems.join('; ') };
    await deps.overview.updateBillingDetails(
      ctx.workspaceId,
      transformed(UpdateBillingDetailsDto, body),
    );
    return { updated: true };
  }

  return [
    {
      name: 'billing',
      description:
        "This workspace's plan and billing.\n\n" +
        'Read: get_overview (plan, status, renewal, card brand/last 4, invoice details, next invoice, usage — owner only), ' +
        'get_usage, list_plans, list_addons, list_invoices, preview_plan_change (planCode).\n' +
        'Change (owner only; each shows a card the owner approves in the web app, stating the price and date effect): ' +
        'change_plan (planCode — a DOWNGRADE, or FREE), cancel (reason?; at the end of the period, never at once), ' +
        'resume (a paused plan), remove_addon (addonType, quantity?), update_billing_details (name, address {line1, line2, city, state, postalCode, country}, taxId).\n' +
        'Maestro NEVER charges the card: upgrade, buy_addon, payment_method and portal return where to send the user (the Plans dialog or the billing page).',
      inputSchema: {
        action: z.enum(BILLING_ACTIONS),
        planCode: z.string().optional(),
        reason: z.enum(CANCEL_REASONS).optional(),
        addonType: z.enum(ADDON_TYPES).optional(),
        quantity: z.number().int().min(1).optional(),
        name: z.string().max(256).optional(),
        address: z
          .object({
            line1: z.string().max(200).nullable().optional(),
            line2: z.string().max(200).nullable().optional(),
            city: z.string().max(200).nullable().optional(),
            state: z.string().max(200).nullable().optional(),
            postalCode: z.string().max(32).nullable().optional(),
            country: z.string().length(2),
          })
          .optional(),
        taxId: z.string().max(64).nullable().optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
      policy: billingPolicy(deps),
      handler: async (args, ctx) => {
        switch (args.action as BillingAction) {
          case 'get_overview':
            return {
              billing: overviewView(
                await deps.overview.overview(ctx.workspaceId),
              ),
            };
          case 'get_usage':
            return {
              usage: await deps.usage.getWorkspaceUsageView(ctx.workspaceId),
            };
          case 'list_plans': {
            const plans = (await deps.plans.getAvailablePlans(
              ctx.workspaceId,
            )) as Array<Record<string, unknown>>;
            return {
              plans: plans.map((p) => ({
                code: p.code,
                name: p.name,
                price: p.priceFormatted,
                channelsPerWorkspace: p.channelsPerWorkspace,
                membersPerWorkspace: p.membersPerWorkspace,
                maxWorkspaces: p.maxWorkspaces,
                isCurrent: p.isCurrent,
                isUpgrade: p.isUpgrade,
                isDowngrade: p.isDowngrade,
                downgradeIssues: p.downgradeIssues,
              })),
            };
          }
          case 'list_addons': {
            const rows = (await deps.addons.getCurrentAddons(
              ctx.workspaceId,
            )) as Array<Record<string, unknown>>;
            return {
              addons: rows.map((r) => ({
                addonType: r.addonType,
                quantity: r.quantity,
                price: r.totalPriceFormatted,
              })),
            };
          }
          case 'list_invoices': {
            const limit = typeof args.limit === 'number' ? args.limit : 12;
            const res = await deps.overview.invoices(ctx.workspaceId, limit);
            // No download links: a provider's hosted invoice URL is a bearer
            // link to the customer's billing record.
            return {
              unavailable: res.invoicesUnavailable,
              invoices: res.invoices.map((i) => ({
                id: i.id,
                date: i.date,
                description: i.description,
                amount: money(i.amountCents, i.currency),
                status: i.status,
              })),
              download:
                'Invoices are downloaded from Settings → Plan & billing.',
            };
          }
          case 'preview_plan_change': {
            const code = str(args.planCode).toUpperCase();
            const p = await deps.plans.previewPlanChange(
              ctx.workspaceId,
              ctx.userId,
              code,
              { quote: true },
            );
            return {
              from: p.currentPlan.name,
              to: p.newPlan.name,
              isUpgrade: p.isUpgrade,
              chargedNow: p.isUpgrade ? money(p.amountDueNowCents) : null,
              effectiveDate: p.effectiveDate,
              newLimits: p.newLimits,
              canChange: p.canChange,
              issues: p.validationIssues,
              ...(p.isUpgrade
                ? {
                    next: 'An upgrade is done by the user in the Plans dialog (navigate_to settings-plans).',
                  }
                : {}),
            };
          }
          case 'change_plan':
            return changePlan(args, ctx);
          case 'cancel':
            await deps.subscription.cancelSubscription(
              ctx.workspaceId,
              ctx.userId,
              true,
              (CANCEL_REASONS as readonly string[]).includes(str(args.reason))
                ? (str(args.reason) as CancelReason)
                : undefined,
            );
            return { cancelled: true, atPeriodEnd: true };
          case 'resume':
            return {
              resumed: true,
              ...(await deps.subscription.resumeSubscription(ctx.userId)),
            };
          case 'remove_addon': {
            const r = await deps.addons.removeAddon(
              ctx.workspaceId,
              ctx.userId,
              str(args.addonType) as AddonTypeDto,
              typeof args.quantity === 'number' ? args.quantity : undefined,
            );
            return { removed: true, remainingQuantity: r.remainingQuantity };
          }
          case 'update_billing_details':
            return updateDetails(args, ctx);
          case 'upgrade':
            return handoff('settings-plans', 'Upgrading charges the card.');
          case 'buy_addon':
            return handoff(
              'settings-billing',
              'Buying an add-on charges the card.',
            );
          case 'payment_method':
          case 'portal':
            return handoff(
              'settings-billing',
              'Payment methods and the payment portal are handled by the user.',
            );
          default:
            return {
              message: `Unknown action. Use one of: ${BILLING_ACTIONS.join(', ')}.`,
            };
        }
      },
    },
  ];
}
