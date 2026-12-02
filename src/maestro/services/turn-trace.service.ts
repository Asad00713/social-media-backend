import { Injectable, Logger } from '@nestjs/common';
import { db } from '../../drizzle/db';
import {
  maestroTurnTraces,
  type TraceStep,
  type TurnTraceStatus,
} from '../../drizzle/schema/maestro-turn-traces.schema';
import { capSteps } from '../trace/truncate';

/** Everything a turn knows about itself when it closes. */
export interface TurnTraceInput {
  /**
   * The assistant row the turn opened — its identity everywhere else.
   *
   * NULL when that row has already been deleted, which the product does for a
   * turn that produced nothing a reader should see. The work still happened,
   * so the trace still goes in; `workspaceId` and `conversationId` keep it
   * findable. ⚠ It must be null rather than the dead id: naming a row that is
   * already gone is a foreign-key violation, which `ON DELETE SET NULL` does
   * not rescue — that fires only when the parent dies after the child exists.
   */
  messageId: string | null;
  workspaceId: string;
  userId: string;
  conversationId: string;
  model: string | null;
  status: TurnTraceStatus;
  startedAt: Date;
  endedAt: Date;
  inputTokens: number;
  outputTokens: number;
  /** The runtime's client-side estimate. See the column's comment. */
  costUsd: number | null;
  /** Our own credits, as charged. Null when the turn was never metered. */
  billedCredits: number | null;
  thinkingChars: number;
  steps: TraceStep[];
}

/**
 * Persists what a Maestro turn did, once, as it closes.
 *
 * Before this, a turn's whole working record was SSE-only: `tool_call`,
 * `tool_result` and `thinking_delta` were translated to events and dropped,
 * the runtime's `costUsd` was computed and discarded, and no duration was
 * measured at all. A turn that behaved oddly left nothing behind to look at.
 *
 * ⚠ Traces cannot be backfilled — every turn served before this shipped is
 * unreconstructible.
 *
 * ## It is fail-soft, and that is the whole contract
 *
 * `record` never throws. A turn that has already answered the user must not
 * fail because its bookkeeping did not save: the answer is the product, the
 * trace is diagnostics. Failures are logged and swallowed, the same way
 * `resolveTone` degrades a cosmetic preference rather than taking the turn
 * down with it.
 */
@Injectable()
export class TurnTraceService {
  private readonly logger = new Logger(TurnTraceService.name);

  /**
   * Write one turn's trace. Returns whether it was stored.
   *
   * Against a double write, the caller's own `traced` flag covers the
   * ordinary case — the success path and the `finally` both reach here — and
   * the PARTIAL unique index on `message_id` covers what it cannot see. The
   * index is partial because a turn row the product deletes leaves its trace
   * behind with a null `message_id`, and any number of those may coexist.
   */
  async record(input: TurnTraceInput): Promise<boolean> {
    try {
      await db.insert(maestroTurnTraces).values({
        messageId: input.messageId,
        workspaceId: input.workspaceId,
        userId: input.userId,
        conversationId: input.conversationId,
        model: input.model,
        status: input.status,
        startedAt: input.startedAt,
        endedAt: input.endedAt,
        // Measured, and floored at zero: a clock that steps backwards mid-turn
        // must not write a negative duration into a column operators sum.
        durationMs: Math.max(
          0,
          input.endedAt.getTime() - input.startedAt.getTime(),
        ),
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        // numeric() takes a string in Drizzle; null stays null.
        costUsd: input.costUsd === null ? null : input.costUsd.toFixed(6),
        billedCredits: input.billedCredits,
        thinkingChars: input.thinkingChars,
        steps: capSteps(input.steps),
      });
      return true;
    } catch (error: unknown) {
      this.logger.error(
        `Failed to record turn trace for message ${input.messageId ?? '(row deleted)'}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }
}
