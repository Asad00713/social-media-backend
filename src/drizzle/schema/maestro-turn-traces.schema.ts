import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { chatMessages, conversations } from './chatbot.schema';
import { workspace } from './workspace.schema';
import { users } from './users.schema';

/** How a turn ended. Mirrors `metadata.maestroTurn.status` on the turn row. */
export const TURN_TRACE_STATUSES = ['complete', 'stopped', 'failed'] as const;
export type TurnTraceStatus = (typeof TURN_TRACE_STATUSES)[number];

/**
 * One tool call the agent made, in the order it made it.
 *
 * `args` and `output` are TRUNCATED (see `truncate-step.ts`): a trace exists
 * to answer "what did the agent do, and what did it cost", and the full
 * payload of a media search is not that.
 */
export interface TraceStep {
  /** 1-based position in the turn. */
  seq: number;
  name: string;
  args: unknown;
  ok: boolean;
  /** Measured from the `tool_call` to its matching `tool_result`. */
  durationMs: number;
  output?: unknown;
  /**
   * Set when the step never produced a result at all — the turn was stopped
   * or died between the call and its result. NOT the tool's own error text,
   * which is an `ok: false` result and lands in `output`.
   */
  error?: string;
}

/**
 * One row per Maestro turn: what the agent actually did, and what it cost.
 *
 * ## Why its own table, and not `chat_messages.metadata`
 *
 * The slots exist there already (`toolCalls`, `thinkingSteps`, from the
 * predecessor chatbot), which makes it the tempting place. It is the wrong
 * one for two measured reasons:
 *
 * - ⚠ `getConversationMessages` is NOT paginated — the whole thread goes to
 *   the browser every time the panel opens. Tool args and outputs are the
 *   largest thing a turn produces, so every reload would ship every past
 *   turn's full trace to a client that needs none of it.
 * - ⚠ Nothing guards the size of `metadata` anywhere today. Traces are
 *   exactly the field that would discover that, in production, as a row that
 *   will not save.
 *
 * A trace is also operator data with a different lifetime from a message:
 * mixing them means neither can be pruned without rewriting the other.
 *
 * ## It is never read by the chat path
 *
 * Written once as the turn closes, read only by operator queries. It
 * deliberately OUTLIVES a deleted turn row — see `messageId` below.
 *
 * Migration: drizzle/migrations/0102_maestro_turn_traces.sql (hand-written).
 */
export const maestroTurnTraces = pgTable(
  'maestro_turn_traces',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /**
     * The assistant row `streamMessage` opens before the model runs.
     *
     * ⚠ NULLABLE, and `ON DELETE SET NULL` rather than CASCADE. The product
     * deliberately deletes the turn row when a turn produced nothing a reader
     * should see, because an empty assistant bubble reads as Maestro having
     * answered with silence. A turn that ran three tools and was then stopped
     * is exactly that case — and also the single most diagnostic turn there
     * is. Under CASCADE, tracing it was impossible: the row it hung off was
     * gone by design. What ran DID run, and that stays true once the bubble
     * leaves the transcript; `workspaceId` and `conversationId` keep the
     * orphan findable.
     *
     * ⚠ SET NULL alone does not rescue that turn — it fires when the parent is
     * deleted AFTER the child exists, and there the delete comes FIRST, which
     * Postgres rejects as a plain FK violation (verified on PG 17). The WRITER
     * passes null; see `turnRowExists` in `MaestroService`. SET NULL covers
     * the other direction: a turn row deleted later leaves its trace behind
     * rather than erasing it.
     *
     * Uniqueness is a PARTIAL unique index in the migration (`WHERE
     * message_id IS NOT NULL`): one trace per turn, any number of orphans.
     */
    messageId: uuid('message_id').references(() => chatMessages.id, {
      onDelete: 'set null',
    }),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    model: varchar('model', { length: 100 }),
    status: varchar('status', { length: 16 })
      .$type<TurnTraceStatus>()
      .notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true }).notNull(),
    /** Measured, not derived at read time. */
    durationMs: integer('duration_ms').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    /**
     * ⚠ The runtime's CLIENT-SIDE ESTIMATE of what the turn cost, not billing
     * truth. The Agent SDK says so outright about the figure it reports.
     * Never reconcile an Anthropic invoice against this column.
     */
    costUsd: numeric('cost_usd', { precision: 12, scale: 6 }),
    /** What the workspace was actually charged, in our own credits. */
    billedCredits: integer('billed_credits'),
    /** How many characters of thinking the model produced — not the text. */
    thinkingChars: integer('thinking_chars').notNull().default(0),
    steps: jsonb('steps')
      .$type<TraceStep[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    // One trace per turn. Partial, so the orphans a deleted turn row leaves
    // behind do not collide with each other.
    uniqueIndex('maestro_turn_traces_message_id_key')
      .on(table.messageId)
      .where(sql`${table.messageId} IS NOT NULL`),
    // The operator query: this workspace's recent turns.
    index('maestro_turn_traces_workspace_created_idx').on(
      table.workspaceId,
      table.createdAt.desc(),
    ),
  ],
);

export type MaestroTurnTrace = typeof maestroTurnTraces.$inferSelect;
export type NewMaestroTurnTrace = typeof maestroTurnTraces.$inferInsert;
