import { Injectable, Inject, Logger } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import type { DbType } from '../../drizzle/db';
import {
  workspaceUsage,
  aiUsageLog,
} from '../../drizzle/schema/billing.schema';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  AI_CREDITS_CHARGED,
  type AiCreditsCharged,
} from '../../ai-usage/charge-events';
import {
  assessAllowance,
  refusalMessage,
  utcDay,
  type Allowance,
} from '../../ai-usage/daily-cap';

export interface TokenBudgetStatus {
  /** The MONTH's numbers — what the usage meter shows. */
  used: number;
  limit: number;
  remaining: number;
  /** True when EITHER the month or the day is out (audit #9). */
  exceeded: boolean;
  resetDate: Date | null;
  daily: { used: number; limit: number; remaining: number; resetsAt: Date };
  /** Which limit is binding when exceeded. */
  reason: 'monthly' | 'daily' | null;
  /** What to tell the person when refused; names the limit and when it lifts. */
  message: string | null;
}

export interface UsageSummary extends TokenBudgetStatus {
  extraPurchased: number;
}

@Injectable()
export class TokenTrackingService {
  private readonly logger = new Logger(TokenTrackingService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly events: EventEmitter2,
  ) {}

  /**
   * Check whether the workspace still has AI token budget remaining.
   *
   * A zero limit, or a workspace with no usage row at all, means NO budget —
   * not an unlimited one. Both used to return `exceeded: false`, which made
   * Maestro and the chatbot free and uncapped for any such workspace. That is
   * the most expensive thing in the app to give away: one Maestro message can
   * run up to 8 API calls at 16,000 max_tokens each.
   *
   * This now agrees with `AiTokenService.checkTokens`, which has always
   * refused on `plan.aiTokensPerMonth === 0` (`hasAccess: false`). The two
   * meters previously decided the same situation in opposite directions, and
   * the permissive one guarded the costlier feature.
   *
   * A missing row is a provisioning gap, not a plan: `workspace.service.ts`
   * writes one on create and `subscription.service.ts` on plan change, so in
   * practice only pre-dating workspaces lack one. Failing closed turns that
   * into a visible "out of credits" the owner can report, instead of silent
   * unmetered spend.
   */
  async checkBudget(workspaceId: string): Promise<TokenBudgetStatus> {
    const usage = await this.db.query.workspaceUsage.findFirst({
      where: eq(workspaceUsage.workspaceId, workspaceId),
    });

    if (!usage) {
      // No usage record = nothing has been provisioned for this workspace, so
      // there is no budget to spend. See the note above: this used to allow.
      return noBudget();
    }

    // A zero limit is no budget, not an unlimited one — `assessAllowance`
    // keeps that rule for the day too.
    return toStatus(assessAllowance(usage, new Date()));
  }

  /**
   * Record token usage after a successful AI operation.
   * Increments the workspace counter and inserts a log entry.
   *
   * Pass `billable: false` to LOG the usage without charging plan credits —
   * used by Maestro BYOK, where the workspace pays Anthropic directly. We still
   * want the log row for abuse detection, support ("how much have I used?") and
   * margin analysis; we just must not double-charge.
   */
  async recordUsage(
    workspaceId: string,
    userId: string,
    tokensUsed: number,
    operation: string,
    details?: {
      apiInputTokens?: number;
      apiOutputTokens?: number;
      inputSummary?: string;
      outputLength?: number;
    },
    options?: { billable?: boolean },
  ): Promise<void> {
    if (tokensUsed <= 0) return;
    const billable = options?.billable !== false;

    try {
      let charged: typeof workspaceUsage.$inferSelect | undefined;
      const chargedAt = new Date();
      if (billable) {
        // Atomic increment to avoid race conditions. The day's counter moves
        // in the SAME statement as the month's, so they can never drift.
        const today = utcDay(chargedAt);
        [charged] = await this.db
          .update(workspaceUsage)
          .set({
            aiTokensUsedThisMonth: sql`${workspaceUsage.aiTokensUsedThisMonth} + ${tokensUsed}`,
            aiTokensUsedToday: sql`CASE WHEN ${workspaceUsage.aiTokensDay} = ${today}::date THEN ${workspaceUsage.aiTokensUsedToday} + ${tokensUsed} ELSE ${tokensUsed} END`,
            aiTokensDay: today,
          })
          .where(eq(workspaceUsage.workspaceId, workspaceId))
          .returning();
      }

      // Insert detailed log entry
      await this.db.insert(aiUsageLog).values({
        workspaceId,
        userId,
        // Suffix un-billed rows so BYOK spend is separable from plan spend.
        operation: billable ? operation : `${operation}_byok`,
        tokensUsed,
        apiInputTokens: details?.apiInputTokens,
        apiOutputTokens: details?.apiOutputTokens,
        inputSummary: details?.inputSummary,
        outputLength: details?.outputLength,
        success: true,
      });

      // BYOK (`billable: false`) never reaches here with a row: its spend is
      // not the plan's, so it neither counts toward the cap nor alerts.
      if (charged) {
        this.events.emit(AI_CREDITS_CHARGED, {
          workspaceId,
          counters: charged,
          chargedAt,
        } satisfies AiCreditsCharged);
      }
    } catch (error) {
      this.logger.error(`Failed to record token usage: ${error}`);
    }
  }

  /**
   * Get a full usage summary for the workspace.
   *
   * `exceeded` here must mean the same thing it means in `checkBudget`, or the
   * usage meter in the UI tells the owner they have budget while the send path
   * refuses them (or the reverse).
   */
  async getUsageSummary(workspaceId: string): Promise<UsageSummary> {
    const usage = await this.db.query.workspaceUsage.findFirst({
      where: eq(workspaceUsage.workspaceId, workspaceId),
    });

    if (!usage) {
      return { ...noBudget(), extraPurchased: 0 };
    }

    // Built by the same function as `checkBudget`, so the two cannot disagree.
    return {
      ...toStatus(assessAllowance(usage, new Date())),
      extraPurchased: usage.extraAiTokensPurchased,
    };
  }
}

/** A workspace with no usage row: nothing provisioned, nothing to spend. */
function noBudget(): TokenBudgetStatus {
  const a = assessAllowance(
    {
      aiTokensLimit: 0,
      extraAiTokensPurchased: 0,
      aiTokensUsedThisMonth: 0,
      aiTokensUsedToday: 0,
      aiTokensDay: null,
      aiTokensResetDate: null,
    },
    new Date(),
  );
  return toStatus(a);
}

function toStatus(a: Allowance): TokenBudgetStatus {
  return {
    used: a.monthly.used,
    limit: a.monthly.limit,
    remaining: a.monthly.remaining,
    exceeded: a.exceeded,
    resetDate: a.monthly.resetsAt,
    daily: a.daily,
    reason: a.reason,
    message: a.exceeded ? refusalMessage(a) : null,
  };
}
