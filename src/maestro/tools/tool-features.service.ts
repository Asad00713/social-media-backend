import { Injectable, Logger } from '@nestjs/common';
import { SubscriptionLookupService } from '../../billing/services/subscription-lookup.service';
import {
  FEATURE_MIN_PLAN,
  planAllows,
  toPlanCode,
  type PlanCode,
  type PlanFeature,
} from '../../billing/plan/plan-features';
import {
  WHATSAPP_COMING_SOON_MESSAGE,
  WhatsAppLaunch,
} from '../../channels/whatsapp-launch';
import { isDiscordOpenForEnv } from '../../channels/discord-launch';
import {
  CAMPAIGNS_COMING_SOON_MESSAGE,
  isCampaignsOpenForEnv,
} from '../../campaigns/campaigns-launch';
import type { ToolContext } from '../maestro.types';
import type { ToolFeature } from './tool-policy';
import type { ToolFeatureChecker } from './tool-features.types';

/**
 * Plan and launch gates for Maestro tools, read from the SAME sources the REST
 * routes read, so a tool can never open what the matching route refuses.
 *
 *  - Plan: `SubscriptionLookupService` + `planAllows`, exactly like
 *    `PlanFeatureGuard`. A resolved plan (FREE and "no subscription" included)
 *    is an answer and fails CLOSED; a lookup that THROWS fails OPEN and is
 *    logged at error. A super admin is exempt, as in the guard.
 *  - Launch: `WhatsAppLaunch`, `isCampaignsOpenForEnv`, `isDiscordOpenForEnv`
 *    — the same functions the routes and `/auth/me` use. No super-admin
 *    bypass, as in those files. A caller with no email is not a tester.
 *  - Slack is not offered (owner decision: only Telegram is). Refused unless
 *    `SLACK_ENABLED` is exactly `'true'`.
 *
 * The answer is a short sentence for the user; the model relays it.
 */

/** What the user was trying to do, as the start of a refusal sentence. */
const FEATURE_ACTIVITY: Record<PlanFeature, string> = {
  'inbox:use': 'Reading and replying to messages',
  'inbox:ai-reply': 'Drafting replies with AI',
  'campaigns:drip': 'Running drip campaigns',
  'campaigns:evergreen': 'Running evergreen campaigns',
  'campaigns:multi-channel': 'Posting one campaign to several channels',
  'calendar:sync': 'Calendar sync',
  'insights:export': 'Exporting Insights',
  'insights:scheduled-reports': 'Scheduling reports',
  'maestro:use': 'Maestro',
  'ads:use': 'Running ads',
  'posts:approval-workflow': 'Approving drafts',
  'brand:kit': 'The brand kit',
  'library:canva-import': 'Importing from Canva',
  'media:video-edit': 'The video editor',
};

const PLAN_LABEL: Record<PlanCode, string> = {
  FREE: 'Free',
  BASIC: 'Basic',
  PRO: 'Pro',
  MAX: 'Max',
  ENTERPRISE: 'Enterprise',
};

export const DISCORD_NOT_AVAILABLE = 'Discord is coming soon.';
export const SLACK_NOT_AVAILABLE = 'Slack is not available yet.';

/** The refusal for a plan feature the workspace's plan does not include. */
export function planRefusal(feature: PlanFeature): string {
  const plan = PLAN_LABEL[FEATURE_MIN_PLAN[feature]];
  return `${FEATURE_ACTIVITY[feature]} needs the ${plan} plan or higher. You can upgrade from Billing.`;
}

/** Slack's launch switch. Fail closed: only the exact string opens it. */
export function isSlackOpenForEnv(): boolean {
  return process.env.SLACK_ENABLED === 'true';
}

@Injectable()
export class MaestroToolFeatures implements ToolFeatureChecker {
  private readonly logger = new Logger(MaestroToolFeatures.name);

  constructor(
    private readonly lookup: SubscriptionLookupService,
    private readonly whatsapp: WhatsAppLaunch,
  ) {}

  async check(
    features: ToolFeature[],
    ctx: ToolContext,
  ): Promise<string | null> {
    if (!features.length) return null;

    // Launch gates first: they are cheap and need no database.
    for (const f of features) {
      if ('launch' in f) {
        const refusal = this.checkLaunch(f.launch, ctx);
        if (refusal) return refusal;
      }
    }

    const planFeatures = features.flatMap((f) => ('plan' in f ? [f.plan] : []));
    if (!planFeatures.length) return null;
    return this.checkPlan(planFeatures, ctx);
  }

  private checkLaunch(
    launch: Extract<ToolFeature, { launch: unknown }>['launch'],
    ctx: ToolContext,
  ): string | null {
    switch (launch) {
      case 'whatsapp':
        return this.whatsapp.isEnabledFor(ctx.email)
          ? null
          : WHATSAPP_COMING_SOON_MESSAGE;
      case 'campaigns':
        return isCampaignsOpenForEnv(ctx.email)
          ? null
          : CAMPAIGNS_COMING_SOON_MESSAGE;
      case 'discord':
        return isDiscordOpenForEnv(ctx.email) ? null : DISCORD_NOT_AVAILABLE;
      case 'slack':
        return isSlackOpenForEnv() ? null : SLACK_NOT_AVAILABLE;
      default: {
        // A new launch key with no rule here is refused, not waved through.
        const unknown: never = launch;
        return `${String(unknown)} is not available yet.`;
      }
    }
  }

  private async checkPlan(
    features: PlanFeature[],
    ctx: ToolContext,
  ): Promise<string | null> {
    // Same exemption as PlanFeatureGuard: inspecting, not using a plan.
    if (ctx.role === 'SUPER_ADMIN') return null;

    // A gated tool with no workspace is a wiring mistake; refuse, as the
    // guard refuses a gated route with no workspace in its path.
    if (!ctx.workspaceId) return planRefusal(features[0]);

    let planCode: string;
    try {
      const subscription = await this.lookup.findByWorkspaceId(ctx.workspaceId);
      planCode = subscription?.planCode ?? 'FREE';
    } catch (err) {
      // An unanswered lookup must not take a paid feature away (see
      // PlanFeatureGuard). Logged at error so a silent pass-through shows.
      this.logger.error(
        `Plan lookup failed for workspace ${ctx.workspaceId}; allowing "${features.join(', ')}" through: ${String(err)}`,
      );
      return null;
    }

    const plan = toPlanCode(planCode);
    const missing = features.find((f) => !planAllows(plan, f));
    return missing ? planRefusal(missing) : null;
  }
}
