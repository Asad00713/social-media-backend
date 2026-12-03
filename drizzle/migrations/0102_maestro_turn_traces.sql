-- 0102 - Maestro turn traces: what the agent actually did, and what it cost.
--
-- WHY
-- A turn's working record was SSE-only and died with the stream. `tool_call`,
-- `tool_result` and `thinking_delta` were translated to events and never
-- stored; the runtime's `cost_usd` estimate was computed, transmitted and
-- discarded; no server-side duration was measured at all. A turn that
-- misbehaved left nothing behind to look at, and traces cannot be
-- backfilled, so every turn served before this is unreconstructible.
--
-- One row per turn, keyed to the assistant row that `streamMessage` opens
-- before the model runs (migration 0101-era code; the turn record itself
-- needed no migration, it rides `chat_messages.metadata`):
--   message_id      the turn row. UNIQUE, so a turn cannot write two
--                   disagreeing traces.
--                   ⚠ ON DELETE **SET NULL**, not CASCADE. The product
--                   deliberately DELETES the turn row when a turn produced
--                   nothing a reader should see — no text, no media, no card
--                   — because an empty assistant bubble reads as Maestro
--                   having answered with silence. A turn that ran three
--                   tools and was then stopped is exactly that case, and it
--                   is also the single most diagnostic turn there is. Under
--                   CASCADE, tracing it was impossible: the row it hung off
--                   was gone by design. NULLABLE keeps the trace — what ran
--                   DID run, and that stays true once the bubble is removed
--                   from the transcript — while workspace_id and
--                   conversation_id keep it findable. The partial UNIQUE
--                   index below then still forbids two traces per turn,
--                   without forbidding many orphans.
--                   ⚠ SET NULL alone is NOT what rescues that turn: it fires
--                   when the parent is deleted AFTER the child exists, and
--                   the delete here comes BEFORE the insert. Verified against
--                   Postgres 17 — inserting a child that names an
--                   already-deleted parent is rejected outright. So the
--                   WRITER must pass NULL, which `MaestroService` does via
--                   its `turnRowExists` flag. SET NULL covers the other
--                   direction: a turn row deleted later (a conversation
--                   tidy-up) leaves its trace behind instead of erasing it.
--   status          complete | stopped | failed, mirroring
--                   metadata.maestroTurn.status at close.
--   duration_ms     measured, not derived at read time.
--   cost_usd        ⚠ the runtime's CLIENT-SIDE ESTIMATE, not billing truth.
--                   The Agent SDK says so about the figure it reports. Never
--                   reconcile an Anthropic invoice against this column.
--   billed_credits  what the workspace was actually charged, in our credits.
--   thinking_chars  how much the model thought, as a COUNT. The text is not
--                   stored: it is already replayed to the model from
--                   history, and keeping it would double the row for
--                   something no operator query asks.
--   steps           [{seq, name, args, ok, duration_ms, output?, error?}],
--                   one per tool call, in order.
--
-- It is NOT a set of keys on chat_messages.metadata, although the slots
-- (toolCalls, thinkingSteps) exist there from the predecessor chatbot. Two
-- measured reasons: getConversationMessages is NOT paginated, so the whole
-- thread goes to the browser on every panel open and every reload would ship
-- every past turn's full trace to a client that needs none of it; and nothing
-- guards the size of metadata anywhere today, so traces would discover that
-- in production as a row that will not save. A trace is also operator data
-- with a different lifetime from a message — mixing them means neither can
-- be pruned without rewriting the other.
--
-- Payload sizes are capped in code (4 KB per args/output, 64 KB per trace,
-- with {truncated: true, bytes: N} recorded when cut), because an uncapped
-- trace row is exactly how error_logs reached 738 MB across 2.1M rows.
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. Additive only: one new table and one index, nothing existing
-- is changed or dropped, and no backfill (traces cannot be backfilled). The
-- old backend never reads or writes the table, so applying this before the
-- deploy is safe. Idempotent: CREATE TABLE / CREATE INDEX IF NOT EXISTS.
--
-- LOCKS AND COST
-- `SET LOCAL lock_timeout = '10s'` comes first. The four foreign keys take
-- SHARE ROW EXCLUSIVE on chat_messages, conversations, workspace and users
-- until COMMIT (the new table is empty, so none of them is scanned). That
-- lock blocks writes to those tables, not reads — and chat_messages is
-- written by every live chat turn, which is why the timeout matters: without
-- it this would queue behind an open transaction on the still-running old
-- instance and every chat write would queue behind that. With it a blocked
-- deploy fails fast and rolls back; retry the deploy. The index is built on
-- an empty table, so it is free.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
--   DROP TABLE IF EXISTS maestro_turn_traces;
-- Revert the code first. If the table is dropped under the new code, chat
-- still works end to end: `TurnTraceService.record` is fail-soft by contract
-- — the write fails, is logged, and the turn closes normally. Dropping it
-- forgets every trace recorded so far, which cannot be recovered.
--
-- RETENTION
-- No pruning job yet; that needs a retention decision. The code-side caps
-- keep per-row growth bounded until there is one. The workspace index below
-- is what a prune would use.
--
-- Never run `db:push` against prod. The boot migrator applies this file.

SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS "maestro_turn_traces" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "message_id" uuid REFERENCES "chat_messages" ("id") ON DELETE SET NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspace" ("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
  "conversation_id" uuid NOT NULL REFERENCES "conversations" ("id") ON DELETE CASCADE,
  "model" varchar(100),
  "status" varchar(16) NOT NULL,
  "started_at" timestamptz NOT NULL,
  "ended_at" timestamptz NOT NULL,
  "duration_ms" integer NOT NULL,
  "input_tokens" integer NOT NULL DEFAULT 0,
  "output_tokens" integer NOT NULL DEFAULT 0,
  "cost_usd" numeric(12, 6),
  "billed_credits" integer,
  "thinking_chars" integer NOT NULL DEFAULT 0,
  "steps" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "maestro_turn_traces_status_chk"
    CHECK ("status" IN ('complete', 'stopped', 'failed')),
  CONSTRAINT "maestro_turn_traces_steps_chk"
    CHECK (jsonb_typeof("steps") = 'array'),
  CONSTRAINT "maestro_turn_traces_duration_chk"
    CHECK ("duration_ms" >= 0),
  CONSTRAINT "maestro_turn_traces_tokens_chk"
    CHECK ("input_tokens" >= 0 AND "output_tokens" >= 0 AND "thinking_chars" >= 0)
);

-- One trace per turn. PARTIAL, because a plain UNIQUE over a nullable column
-- would be satisfied by any number of NULLs in Postgres anyway — spelling it
-- out says the orphans are intended, not an oversight.
CREATE UNIQUE INDEX IF NOT EXISTS "maestro_turn_traces_message_id_key"
  ON "maestro_turn_traces" ("message_id") WHERE "message_id" IS NOT NULL;

-- The operator query: this workspace's recent turns, newest first. Also what
-- a future retention job would scan.
CREATE INDEX IF NOT EXISTS "maestro_turn_traces_workspace_created_idx"
  ON "maestro_turn_traces" ("workspace_id", "created_at" DESC);
