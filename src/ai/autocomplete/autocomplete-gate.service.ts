import { Injectable, Logger } from '@nestjs/common';
import { WorkspaceAccessService } from '../../workspace-members/workspace-access.service';
import type { Capability } from '../../workspace-members/role-capabilities';
import { MaestroLaunch } from '../../maestro/maestro-launch';
import { SubscriptionLookupService } from '../../billing/services/subscription-lookup.service';
import {
  planAllows,
  toPlanCode,
  type PlanFeature,
} from '../../billing/plan/plan-features';
import type { AutocompleteSurface } from './lib/completion-prompt';

/** The role each surface needs: the same as the feature it types into. */
export const SURFACE_CAPABILITY: Record<AutocompleteSurface, Capability> = {
  // Maestro chat re-checks `posts:draft` on every turn (MaestroService).
  maestro: 'posts:draft',
  // The composer's AI writing routes are `posts:draft`.
  composer: 'posts:draft',
  // The inbox AI reply routes are `inbox:reply`.
  inbox: 'inbox:reply',
};

/**
 * The plan features each surface needs. Maestro chat has no plan key of its
 * own (its gate is the launch switch); AI writing in the composer is live on
 * every plan (ai-writing-launch.spec.ts); the inbox and its AI replies are
 * paid features.
 */
export const SURFACE_PLAN_FEATURES: Record<AutocompleteSurface, PlanFeature[]> =
  {
    maestro: [],
    composer: [],
    inbox: ['inbox:use', 'inbox:ai-reply'],
  };

export interface GateCaller {
  userId: string;
  email?: string | null;
}

/**
 * Whether this caller may get suggestions on this surface, mirroring the
 * feature's own gates.
 *
 * Membership and role THROW (404, as WorkspaceAccessService answers a
 * stranger): that is access control, not a quiet "no". A closed launch or a
 * plan without the feature answers false, so the caller returns '' and the
 * person never sees an error for a feature they are not on.
 */
@Injectable()
export class AutocompleteGateService {
  private readonly logger = new Logger(AutocompleteGateService.name);

  constructor(
    private readonly access: WorkspaceAccessService,
    private readonly maestroLaunch: MaestroLaunch,
    private readonly subscriptions: SubscriptionLookupService,
  ) {}

  async allows(
    surface: AutocompleteSurface,
    workspaceId: string,
    caller: GateCaller,
  ): Promise<boolean> {
    const role = await this.access.assertCan(
      workspaceId,
      caller.userId,
      SURFACE_CAPABILITY[surface],
    );
    if (
      surface === 'maestro' &&
      !this.maestroLaunch.isEnabledFor(caller.email)
    ) {
      return false;
    }
    const features = SURFACE_PLAN_FEATURES[surface];
    if (features.length === 0) return true;
    // Inspecting, not using a plan: PlanFeatureGuard's exemption.
    if (role === 'SUPER_ADMIN') return true;
    return this.planAllowsAll(workspaceId, features);
  }

  private async planAllowsAll(
    workspaceId: string,
    features: PlanFeature[],
  ): Promise<boolean> {
    let planCode: string;
    try {
      const sub = await this.subscriptions.findByWorkspaceId(workspaceId);
      planCode = sub?.planCode ?? 'FREE';
    } catch (err) {
      // As PlanFeatureGuard: an unanswered lookup must not take a paid
      // feature away. Logged at error so a silent pass-through shows.
      this.logger.error(
        `Plan lookup failed for workspace ${workspaceId}; allowing autocomplete: ${String(err)}`,
      );
      return true;
    }
    const plan = toPlanCode(planCode);
    return features.every((f) => planAllows(plan, f));
  }
}
