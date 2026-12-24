import {
  Injectable,
  Logger,
  Inject,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import type { DbType } from '../../drizzle/db';
import { getNextTokenResetDate } from '../../billing/services/token-reset.util';
import {
  workspace,
  workspaceUsage,
  subscriptions,
  plans,
  aiUsageLog,
  usageEvents,
} from '../../drizzle/schema';
import { and, eq, sql } from 'drizzle-orm';
import { liveWorkspaces } from '../../posts/soft-delete/soft-delete';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  AI_CREDITS_CHARGED,
  type AiCreditsCharged,
} from '../../ai-usage/charge-events';
import {
  assessAllowance,
  refusalMessage,
  utcDay,
} from '../../ai-usage/daily-cap';
import { imageGenerationCost } from '../image-generation/image-generation.constants';

// Token costs per operation.
//
// These are CREDITS, not Anthropic tokens: a fixed price per operation, which
// is why the numbers are small and round. The real API usage is recorded on
// `ai_usage_log` (apiInputTokens/apiOutputTokens) but never drives the
// deduction. That keeps a user's balance predictable, and it puts the burden
// on this table to stay in line with what each operation actually costs us.
//
// What every credit is worth, measured 2026-11-20: a text operation runs on
// Haiku 5.5 ($0.10/$0.50 per MTok) and costs us about $0.000054 per credit.
// Keep new operations near that figure, or they are priced wrong.

/**
 * Operations that write for several channels at once cost a base plus a
 * per-channel amount, charged only for the channels that came back
 * (`perChannelCost`). Priced for Haiku 5.5, the launch writer (owner,
 * 2026-12-12). The prompt improver and limit repairs are covered by the base.
 * Each is a one-line change here; `GET /ai/costs` serves whatever these say.
 * Moving CAPTION_WRITER_MODEL to Sonnet 5.5 (~20x Haiku per token) needs a
 * re-price first: `ai_usage_log` now records the API tokens to price from.
 */
export const WRITE_CHANNELS_COST = { base: 5, perChannel: 3 } as const;
/** Fit adapts an existing caption per channel, on Haiku. */
export const FIT_CHANNELS_COST = { base: 3, perChannel: 3 } as const;

export const PER_CHANNEL_COSTS = {
  write_channels: WRITE_CHANNELS_COST,
  fit_channels: FIT_CHANNELS_COST,
} as const;
export type PerChannelOperation = keyof typeof PER_CHANNEL_COSTS;

/** What a multi-channel run costs when `channels` of them succeed. */
export function perChannelCost(
  operation: PerChannelOperation,
  channels: number,
): number {
  const { base, perChannel } = PER_CHANNEL_COSTS[operation];
  return base + perChannel * channels;
}

export const AI_OPERATION_COSTS: Record<string, number> = {
  // Tier 1 - Basic (2 tokens)
  generate_hashtags: 2,
  generate_bio: 2,
  // Tier 2 - Standard (5 tokens)
  generate_post: 5,
  generate_caption: 5,
  improve_post: 5,
  repurpose_content: 5,
  translate_content: 5,
  suggest_reply: 5, // one inbox reply draft
  first_week_draft: 5, // one drafted post of the Home "first week"
  finish_draft: 5, // composer Maestro: continue a half-written caption
  link_to_post: 5, // composer Maestro: a post from a page's title/description
  fill_blanks: 5, // composer Maestro: template {{blanks}} from stated facts
  // Tier 3 - Advanced (8 tokens)
  generate_ideas: 8,
  generate_youtube_metadata: 8,
  generate_variations: 8,
  generate_caption_variants: 8, // 1–4 captions from one idea, billed as one unit
  analyze_post: 8,
  generate_per_channel: 8,
  // Multi-channel: the BASE of base + perChannel x channels (PER_CHANNEL_COSTS).
  fit_channels: FIT_CHANNELS_COST.base, // composer: one caption adapted per channel
  write_channels: WRITE_CHANNELS_COST.base, // composer: written fresh per channel
  brand_learn: 8, // read a brand's posts into a one-line profile (Home first week)
  // Tier 4 - Complex (10 tokens)
  generate_thread: 10,
  // Tier 5 - Premium (15 tokens per platform)
  generate_drip_content: 15,
  // Tier 6 - Vision (200 tokens)
  //
  // Alt text is the one operation that sends an IMAGE to a vision model, and
  // it is two orders of magnitude more expensive than any text operation:
  //
  //   - the model is Sonnet 5.5, not Haiku 5.5 — 20x the per-token price
  //     (alt-text.service.ts picks Claude whenever ANTHROPIC_API_KEY is set,
  //     so this is the production path, not a fallback)
  //   - the image itself is ~800–1,400 input tokens. Claude charges
  //     (width x height) / 750, and the long edge is capped at 1024 (by
  //     Cloudinary for a legacy picture, `vision.ts`; by sharp for an R2 one,
  //     `toVisionJpeg`), so a square photo alone is ~1,400 tokens before the
  //     prompt
  //   - `max_tokens` is 2048 to leave room for the model's thinking, which
  //     bills as output
  //
  // Measured worst case: ~$0.0121 per description. At the old price of 2
  // credits that was ~$0.00011 charged — undercharging by about 112x, so a
  // Basic workspace spending its whole allowance on alt text cost us $33
  // against $5 of revenue. Bulk media upload reaches that honestly.
  //
  // 200 credits puts it back in line with every other operation. If this ever
  // needs to be cheaper for users, move it to Haiku 5.5 (~12 credits) and
  // accept weaker descriptions — but alt text is an accessibility feature
  // read by people who cannot see the image, so quality is the point.
  generate_alt_text: 200,
  // Tier 7 - Audio (200 tokens)
  //
  // Transcription is billed by the MINUTE by the provider, not by the token,
  // which is why it does not belong in the text tiers either. ElevenLabs
  // Scribe is $0.20 per hour of audio, and `elevenlabs-stt.service.ts` caps a
  // clip at 180 seconds, so the worst case is 3 minutes = $0.010 per call —
  // 37x what 5 credits were worth. A Basic workspace spending its allowance
  // on voice input cost us $20 against $5 of revenue.
  //
  // Priced at the cap rather than per second: the service already refuses
  // anything over 3 minutes, so this is a real ceiling, and a flat price is
  // what makes a credit balance predictable. It does mean a 20-second note
  // costs the same as a 3-minute one; if that proves unpopular, charge
  // per 30 seconds of `durationSeconds` (which the service already receives)
  // instead of adding a second flat tier.
  speech_to_text: 200,
  // Tier 8 - Image generation (FLUX.2 on Cloudflare Workers AI)
  //
  // Billed by Cloudflare per megapixel (klein) or per tile per step (dev),
  // not by the token. The price of a SQUARE image with no reference; the
  // full formula (tiles, references) is imageGenerationCost. The hidden
  // prompt enhancer (one Haiku call) is included, never billed on its own.
  image_generation_klein: imageGenerationCost('klein', 'square', 0),
  image_generation_dev: imageGenerationCost('dev', 'square', 0),
};

/**
 * The `code` on a refused AI call, so a client can tell the limits apart
 * without reading the message. The status and message of each refusal are
 * unchanged; the code is added beside them.
 *
 * - `AI_DAILY_CAP` (400): today's allowance is spent; the month still has
 *   credits, and it starts over at midnight UTC.
 * - `AI_CREDITS_EXHAUSTED` (400): the month's credits are spent.
 * - `AI_NOT_IN_PLAN` (403): no active subscription, or a plan with no AI.
 */
export const AI_DAILY_CAP_CODE = 'AI_DAILY_CAP';
export const AI_CREDITS_EXHAUSTED_CODE = 'AI_CREDITS_EXHAUSTED';
export const AI_NOT_IN_PLAN_CODE = 'AI_NOT_IN_PLAN';

export interface TokenCheckResult {
  hasAccess: boolean;
  tokensAvailable: number;
  tokensRequired: number;
  monthlyLimit: number;
  usedThisMonth: number;
  extraPurchased: number;
  resetsAt: Date | null;
  /** The day's limit (audit #9); 0 when the plan has no AI. */
  dailyLimit: number;
  usedToday: number;
  /** Which limit refused the request; null when it has access. */
  limitedBy: 'monthly' | 'daily' | null;
  message?: string;
}

export interface TokenDeductResult {
  success: boolean;
  tokensDeducted: number;
  tokensRemaining: number;
  monthlyLimit: number;
  resetsAt: Date | null;
}

/** `ai_usage_log.platform` is varchar(30). */
export const AI_LOG_PLATFORM_MAX = 30;

/**
 * The platform as the log column can hold it. The row is written after the
 * credits are taken, so an overflow there charged the person and then
 * returned a 500: a list (`platforms.join(',')`, first week) is logged as
 * `multi`, and anything else longer than the column (an unbounded DTO field)
 * is cut to it, counted in characters as Postgres counts.
 */
export function logPlatform(platform: string | undefined): string | undefined {
  const value = platform?.trim();
  if (!value) return undefined;
  if (value.includes(',')) return 'multi';
  return [...value].slice(0, AI_LOG_PLATFORM_MAX).join('');
}

/** What a metered operation returns. */
export interface MeteredResult<T> {
  result: T;
  outputLength?: number;
  /**
   * The credits to charge, when the price depends on the outcome (base +
   * per successful channel). Left out: the operation's flat price.
   */
  tokensUsed?: number;
  /** The provider's own token counts, recorded on `ai_usage_log`. */
  apiInputTokens?: number;
  apiOutputTokens?: number;
}

export interface MeterOptions {
  /**
   * What the pre-call check asks the balance to cover, when it is not the
   * flat price: a multi-channel run's cost if every channel succeeds.
   */
  tokensRequired?: number;
}

export interface LogUsageParams {
  workspaceId: string;
  userId: string;
  operation: string;
  tokensUsed: number;
  platform?: string;
  inputSummary?: string;
  outputLength?: number;
  success: boolean;
  errorMessage?: string;
  apiInputTokens?: number;
  apiOutputTokens?: number;
}

@Injectable()
export class AiTokenService {
  private readonly logger = new Logger(AiTokenService.name);

  constructor(
    @Inject(DRIZZLE) private db: DbType,
    private readonly events: EventEmitter2,
  ) {}

  /**
   * The account that pays for this workspace. Null when the workspace is gone,
   * which the caller treats the same as having no subscription.
   */
  private async resolveOwnerId(workspaceId: string): Promise<string | null> {
    const row = await this.db.query.workspace.findFirst({
      where: and(eq(workspace.id, workspaceId), liveWorkspaces()),
      columns: { ownerId: true },
    });
    return row?.ownerId ?? null;
  }

  /**
   * Get the token cost for an operation
   */
  getOperationCost(operation: string): number {
    return AI_OPERATION_COSTS[operation] || 5; // Default to 5 if unknown
  }

  /**
   * Check if workspace has AI access and sufficient tokens
   */
  async checkTokens(
    workspaceId: string,
    operation: string,
    /** Overrides the flat price: a multi-channel run's most it can cost. */
    required?: number,
  ): Promise<TokenCheckResult> {
    const tokensRequired = required ?? this.getOperationCost(operation);

    // Subscriptions are account-scoped: the plan covering this workspace is
    // its owner's. Resolve the owner first, then read their one subscription.
    const ownerId = await this.resolveOwnerId(workspaceId);

    const subscription = ownerId
      ? await this.db.query.subscriptions.findFirst({
          where: eq(subscriptions.userId, ownerId),
          with: {
            plan: true,
          },
        })
      : null;

    if (!subscription || subscription.status !== 'active') {
      return {
        hasAccess: false,
        tokensAvailable: 0,
        tokensRequired,
        monthlyLimit: 0,
        usedThisMonth: 0,
        extraPurchased: 0,
        resetsAt: null,
        dailyLimit: 0,
        usedToday: 0,
        limitedBy: 'monthly',
        message: 'No active subscription found',
      };
    }

    const plan = subscription.plan;
    if (!plan || plan.aiTokensPerMonth === 0) {
      return {
        hasAccess: false,
        tokensAvailable: 0,
        tokensRequired,
        monthlyLimit: 0,
        usedThisMonth: 0,
        extraPurchased: 0,
        resetsAt: null,
        dailyLimit: 0,
        usedToday: 0,
        limitedBy: 'monthly',
        message:
          'Your plan does not include AI features. Please upgrade to Pro or Max.',
      };
    }

    // Get workspace usage
    let usage = await this.db.query.workspaceUsage.findFirst({
      where: eq(workspaceUsage.workspaceId, workspaceId),
    });

    // Initialize usage if not exists
    if (!usage) {
      const resetDate = this.getNextResetDate();
      const [newUsage] = await this.db
        .insert(workspaceUsage)
        .values({
          workspaceId,
          channelsCount: 0,
          channelsLimit: plan.channelsPerWorkspace,
          membersCount: 1,
          membersLimit: plan.membersPerWorkspace,
          aiTokensUsedThisMonth: 0,
          aiTokensLimit: plan.aiTokensPerMonth,
          storageBytesLimit: plan.storageBytesPerWorkspace,
          extraAiTokensPurchased: 0,
          aiTokensResetDate: resetDate,
        })
        .returning();
      usage = newUsage;
    }

    // Check if we need to reset tokens (new month)
    if (usage.aiTokensResetDate && new Date() >= usage.aiTokensResetDate) {
      await this.resetMonthlyTokens(workspaceId, plan.aiTokensPerMonth);
      usage = await this.db.query.workspaceUsage.findFirst({
        where: eq(workspaceUsage.workspaceId, workspaceId),
      });
    }

    const allowance = assessAllowance(
      {
        aiTokensLimit: usage?.aiTokensLimit || 0,
        extraAiTokensPurchased: usage?.extraAiTokensPurchased || 0,
        aiTokensUsedThisMonth: usage?.aiTokensUsedThisMonth || 0,
        aiTokensUsedToday: usage?.aiTokensUsedToday || 0,
        aiTokensDay: usage?.aiTokensDay ?? null,
        aiTokensResetDate: usage?.aiTokensResetDate ?? null,
      },
      new Date(),
    );
    // `tokensAvailable` is the smaller of the month's and the day's room.
    // ⚠ Drip reads THIS field, not `hasAccess` — capping only `hasAccess`
    // would have left drip spending past the daily limit.
    const monthlyAvailable = allowance.monthly.remaining;
    const tokensAvailable = allowance.remaining;
    const hasAccess = tokensAvailable >= tokensRequired;
    const limitedBy = hasAccess
      ? null
      : monthlyAvailable < tokensRequired
        ? 'monthly'
        : 'daily';

    return {
      hasAccess,
      tokensAvailable,
      tokensRequired,
      monthlyLimit: usage?.aiTokensLimit || 0,
      usedThisMonth: usage?.aiTokensUsedThisMonth || 0,
      extraPurchased: usage?.extraAiTokensPurchased || 0,
      resetsAt: usage?.aiTokensResetDate || null,
      dailyLimit: allowance.daily.limit,
      usedToday: allowance.daily.used,
      limitedBy,
      message:
        limitedBy === 'daily'
          ? refusalMessage({ ...allowance, reason: 'daily' })
          : limitedBy === 'monthly'
            ? `Insufficient tokens. You need ${tokensRequired} tokens but only have ${monthlyAvailable} available.`
            : undefined,
    };
  }

  /**
   * Deduct tokens after successful AI operation
   */
  async deductTokens(
    workspaceId: string,
    userId: string,
    operation: string,
    tokensUsed?: number,
  ): Promise<TokenDeductResult> {
    const tokens = tokensUsed || this.getOperationCost(operation);

    // Update workspace usage. The day's counter moves in the SAME statement
    // as the month's, so the two can never drift (audit #9).
    const chargedAt = new Date();
    const today = utcDay(chargedAt);
    const [updated] = await this.db
      .update(workspaceUsage)
      .set({
        aiTokensUsedThisMonth: sql`${workspaceUsage.aiTokensUsedThisMonth} + ${tokens}`,
        aiTokensUsedToday: sql`CASE WHEN ${workspaceUsage.aiTokensDay} = ${today}::date THEN ${workspaceUsage.aiTokensUsedToday} + ${tokens} ELSE ${tokens} END`,
        aiTokensDay: today,
        updatedAt: new Date(),
      })
      .where(eq(workspaceUsage.workspaceId, workspaceId))
      .returning();

    // Log usage event for audit trail
    await this.db.insert(usageEvents).values({
      workspaceId,
      eventType: 'AI_TOKENS_USED',
      resourceType: 'AI_TOKENS',
      quantityBefore: updated.aiTokensUsedThisMonth - tokens,
      quantityAfter: updated.aiTokensUsedThisMonth,
      quantityDelta: tokens,
      triggeredByUserId: userId,
      metadata: { operation },
    });

    // The alerts listen (AiUsageAlertsService); they run after this returns
    // and never fail the AI call that just succeeded.
    this.events.emit(AI_CREDITS_CHARGED, {
      workspaceId,
      counters: updated,
      chargedAt,
    } satisfies AiCreditsCharged);

    const tokensRemaining =
      updated.aiTokensLimit +
      updated.extraAiTokensPurchased -
      updated.aiTokensUsedThisMonth;

    return {
      success: true,
      tokensDeducted: tokens,
      tokensRemaining: Math.max(0, tokensRemaining),
      monthlyLimit: updated.aiTokensLimit,
      resetsAt: updated.aiTokensResetDate,
    };
  }

  /**
   * Log AI usage for detailed tracking
   */
  async logUsage(params: LogUsageParams): Promise<void> {
    await this.db.insert(aiUsageLog).values({
      workspaceId: params.workspaceId,
      userId: params.userId,
      operation: params.operation,
      tokensUsed: params.tokensUsed,
      platform: logPlatform(params.platform),
      inputSummary: params.inputSummary,
      outputLength: params.outputLength,
      success: params.success,
      errorMessage: params.errorMessage,
      apiInputTokens: params.apiInputTokens,
      apiOutputTokens: params.apiOutputTokens,
    });
  }

  /**
   * Reset monthly tokens (called when reset date is reached)
   */
  private async resetMonthlyTokens(
    workspaceId: string,
    newLimit: number,
  ): Promise<void> {
    const newResetDate = this.getNextResetDate();

    await this.db
      .update(workspaceUsage)
      .set({
        aiTokensUsedThisMonth: 0,
        aiTokensLimit: newLimit,
        aiTokensResetDate: newResetDate,
        updatedAt: new Date(),
      })
      .where(eq(workspaceUsage.workspaceId, workspaceId));

    // Log the reset event
    await this.db.insert(usageEvents).values({
      workspaceId,
      eventType: 'AI_TOKENS_RESET',
      resourceType: 'AI_TOKENS',
      quantityBefore: 0, // Doesn't matter for reset
      quantityAfter: 0,
      quantityDelta: 0,
      metadata: { newLimit, resetDate: newResetDate.toISOString() },
    });

    this.logger.log(`Reset AI tokens for workspace ${workspaceId}`);
  }

  /**
   * Get the next monthly reset date (first of next month).
   *
   * Delegates so that this service and the four billing/workspace insert sites
   * cannot drift apart on what "next cycle" means.
   */
  private getNextResetDate(): Date {
    return getNextTokenResetDate();
  }

  /**
   * Get AI usage statistics for a workspace
   */
  async getWorkspaceAiUsage(workspaceId: string) {
    const usage = await this.db.query.workspaceUsage.findFirst({
      where: eq(workspaceUsage.workspaceId, workspaceId),
    });

    if (!usage) {
      return {
        used: 0,
        limit: 0,
        extraPurchased: 0,
        remaining: 0,
        resetsAt: null,
      };
    }

    return {
      used: usage.aiTokensUsedThisMonth,
      limit: usage.aiTokensLimit,
      extraPurchased: usage.extraAiTokensPurchased,
      remaining: Math.max(
        0,
        usage.aiTokensLimit +
          usage.extraAiTokensPurchased -
          usage.aiTokensUsedThisMonth,
      ),
      resetsAt: usage.aiTokensResetDate,
    };
  }

  /**
   * Get recent AI usage logs for a workspace
   */
  async getRecentUsageLogs(workspaceId: string, limit: number = 20) {
    const logs = await this.db.query.aiUsageLog.findMany({
      where: eq(aiUsageLog.workspaceId, workspaceId),
      orderBy: (aiUsageLog, { desc }) => [desc(aiUsageLog.createdAt)],
      limit,
      with: {
        user: {
          columns: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    return logs;
  }

  /**
   * Add purchased tokens to workspace
   */
  async addPurchasedTokens(
    workspaceId: string,
    tokensToAdd: number,
    userId?: string,
  ): Promise<void> {
    await this.db
      .update(workspaceUsage)
      .set({
        extraAiTokensPurchased: sql`${workspaceUsage.extraAiTokensPurchased} + ${tokensToAdd}`,
        updatedAt: new Date(),
      })
      .where(eq(workspaceUsage.workspaceId, workspaceId));

    // Log the purchase event
    await this.db.insert(usageEvents).values({
      workspaceId,
      eventType: 'AI_TOKENS_ADDON_ADDED',
      resourceType: 'AI_TOKENS',
      quantityBefore: 0,
      quantityAfter: tokensToAdd,
      quantityDelta: tokensToAdd,
      triggeredByUserId: userId,
      metadata: { tokensPurchased: tokensToAdd },
    });

    this.logger.log(
      `Added ${tokensToAdd} purchased tokens to workspace ${workspaceId}`,
    );
  }

  /**
   * Validate and execute an AI operation with token management
   * This is the main method to be called before any AI operation
   */
  async executeWithTokens<T>(
    workspaceId: string,
    userId: string,
    operation: string,
    platform: string | undefined,
    inputSummary: string,
    executeOperation: () => Promise<MeteredResult<T>>,
    options: MeterOptions = {},
  ): Promise<{ result: T; usage: TokenDeductResult }> {
    // Check tokens first
    const tokenCheck = await this.checkTokens(
      workspaceId,
      operation,
      options.tokensRequired,
    );

    if (!tokenCheck.hasAccess) {
      // Log failed attempt
      await this.logUsage({
        workspaceId,
        userId,
        operation,
        tokensUsed: 0,
        platform,
        inputSummary,
        success: false,
        errorMessage: tokenCheck.message,
      });

      // Same statuses and messages as always; the `code` says which limit.
      if (tokenCheck.monthlyLimit === 0) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: AI_NOT_IN_PLAN_CODE,
          message: tokenCheck.message,
        });
      }
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code:
          tokenCheck.limitedBy === 'daily'
            ? AI_DAILY_CAP_CODE
            : AI_CREDITS_EXHAUSTED_CODE,
        message: tokenCheck.message,
      });
    }

    try {
      // Execute the AI operation
      const {
        result,
        outputLength,
        tokensUsed,
        apiInputTokens,
        apiOutputTokens,
      } = await executeOperation();
      // The operation says what it cost when that depends on its outcome
      // (the channels that succeeded); otherwise the flat price.
      const charged = tokensUsed ?? this.getOperationCost(operation);

      // Deduct tokens
      const deductResult = await this.deductTokens(
        workspaceId,
        userId,
        operation,
        charged,
      );

      // Log successful usage
      await this.logUsage({
        workspaceId,
        userId,
        operation,
        tokensUsed: charged,
        platform,
        inputSummary,
        outputLength,
        success: true,
        apiInputTokens,
        apiOutputTokens,
      });

      return { result, usage: deductResult };
    } catch (error) {
      // Log failed operation (don't deduct tokens on failure)
      await this.logUsage({
        workspaceId,
        userId,
        operation,
        tokensUsed: 0,
        platform,
        inputSummary,
        success: false,
        errorMessage: error.message,
      });

      throw error;
    }
  }
}
