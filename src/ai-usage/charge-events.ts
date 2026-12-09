import type { UsageCounters } from './daily-cap';

/**
 * Emitted by BOTH AI meters after credits are charged, with the counters the
 * charging UPDATE returned (audit #9). `AiUsageAlertsService` listens.
 *
 * An event, not a constructor dependency, on purpose: the meters live in leaf
 * modules (`AiModule` is proven to build without Redis), and alerts need
 * email and notifications, which do not. Injecting the alerter into the
 * meters dragged EmailModule — and its Redis client — into every module that
 * provides one.
 *
 * ⚠ The cost of that decoupling is that a listener nobody registered fails
 * SILENTLY. `ai-usage-wiring.spec.ts` guards it: AppModule must import
 * `EventEmitterModule.forRoot()` and `AiUsageModule`, and the listener must be
 * on this exact name.
 */
export const AI_CREDITS_CHARGED = 'ai.credits.charged';

export interface AiCreditsCharged {
  workspaceId: string;
  counters: UsageCounters;
  /**
   * When the charge was counted — the instant whose UTC day the meter wrote
   * into `aiTokensDay`. The listener runs on a later tick; judging "today"
   * by its own clock would read a charge at 23:59:59.990 as yesterday's and
   * drop that day's alert.
   */
  chargedAt: Date;
}
