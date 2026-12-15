-- 0109 - WhatsApp templates lifecycle: drafts, history, name locks, per-WABA
--        state and saved places, on top of the existing Meta mirror
--        (whatsapp_message_templates, created by 0027).
--
-- WHY
-- A template now lives in one row through its whole life:
--   DRAFT -> SUBMITTING -> PENDING -> APPROVED / REJECTED / PAUSED ...
-- so the mirror table gains the columns that life needs (title, spec, quality,
-- pause / disable info, authorship, timestamps, draft_version for autosave
-- concurrency) and four small tables around it:
--   whatsapp_template_events      History and the edit quota
--   whatsapp_template_name_locks  Meta's 30-day lock on a deleted name+language
--   whatsapp_waba_states          account picker, last sync, template limit
--   whatsapp_saved_places         saved places for the location header
-- Templates belong to the WABA, not to one number, so the per-channel unique
-- index is replaced by one per (workspace, waba, name, language) that exempts
-- DRAFT rows (a half-typed name must never block autosave).
-- Spec: WhatsApp templates spec, section 3.
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. Idempotent: ADD COLUMN / CREATE TABLE / CREATE INDEX all use
-- IF NOT EXISTS, DROP INDEX uses IF EXISTS. Additive EXCEPT two statements:
--
--   1. ALTER COLUMN "meta_template_id" DROP NOT NULL. A widening: drafts have
--      no Meta id yet. Old code always writes the id, so it is unaffected.
--
--   2. The duplicate cleanup DELETE below. Two numbers of one WABA in one
--      workspace used to sync the same Meta template twice (one row per
--      channel), and the new unique index cannot be built while both exist.
--      The DELETE removes the row with the HIGHER channel_id of each such
--      pair, keeping the lowest. Every row that exists before 0109 is a pure
--      Meta mirror (no user data lives in this table yet: drafts do not exist
--      until this release is live), and the next sync re-creates anything Meta
--      still has. The DELETE is scoped to mirror rows only: both sides must be
--      non-DRAFT and carry a Meta id, so a draft or an in-flight SUBMITTING
--      row can never be removed by it (if one ever collides, the unique index
--      build fails loudly and the deploy rolls back, which is the safe side).
--
-- RUN THIS ON PROD FIRST (Railway console). Expected: 0 rows (WhatsApp connect
-- is still gated to testers). If it returns rows, report the count before
-- shipping; those are the rows the DELETE removes (the extra copies).
--
--   SELECT workspace_id, waba_id, name, language, count(*)
--     FROM whatsapp_message_templates
--    GROUP BY 1, 2, 3, 4
--   HAVING count(*) > 1;
--
-- LOCKS AND COST
-- `SET LOCAL lock_timeout = '10s'` comes first. ALTER TABLE ... ADD COLUMN
-- with no default (or a constant one: draft_version) is metadata-only on PG
-- 11+, no rewrite. The table is small (a mirror of Meta's template list), so
-- the DELETE and the two index builds hold their locks for milliseconds. The
-- timeout stops the first ALTER queueing behind a long transaction on the
-- still-running old instance and holding every request behind it. A blocked
-- deploy fails fast and rolls back. Retry the deploy.
-- The new foreign keys to "users" and "workspace" take a brief SHARE ROW
-- EXCLUSIVE lock on those two tables until COMMIT, bounded by the same
-- lock_timeout and held for milliseconds.
--
-- OLD CODE ON THE NEW SCHEMA
-- Old code never writes a local status, so it keeps working. Its sync would
-- delete drafts, which is why this migration MUST ship in the same deploy as
-- the new sync (drafts only appear once the new code is live).
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
-- Revert the code first. The columns and tables stay (unused). The partial
-- unique index is compatible with old code, which writes one row per channel,
-- except that two numbers of one WABA would now collide on insert (old sync
-- logs and skips that channel). To go further back:
--   CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_templates_channel_name_lang_uq"
--     ON "whatsapp_message_templates" ("channel_id", "name", "language");
-- The deleted duplicate rows are not restored by anything but the next sync.

SET LOCAL lock_timeout = '10s';

ALTER TABLE "whatsapp_message_templates"
  ADD COLUMN IF NOT EXISTS "title" varchar(512),
  ADD COLUMN IF NOT EXISTS "template_type" varchar(32),
  ADD COLUMN IF NOT EXISTS "sub_category" varchar(64),
  ADD COLUMN IF NOT EXISTS "parameter_format" varchar(16),
  ADD COLUMN IF NOT EXISTS "spec" jsonb,
  ADD COLUMN IF NOT EXISTS "requested_category" varchar(32),
  ADD COLUMN IF NOT EXISTS "previous_category" varchar(32),
  ADD COLUMN IF NOT EXISTS "category_changed_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "pending_category" varchar(32),
  ADD COLUMN IF NOT EXISTS "pending_category_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "quality_score" varchar(16),
  ADD COLUMN IF NOT EXISTS "quality_updated_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "rejection_info" jsonb,
  ADD COLUMN IF NOT EXISTS "paused_until" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "pause_reason" varchar(32),
  ADD COLUMN IF NOT EXISTS "disabled_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "ttl_seconds" integer,
  ADD COLUMN IF NOT EXISTS "library_template_name" varchar(512),
  ADD COLUMN IF NOT EXISTS "origin" jsonb,
  ADD COLUMN IF NOT EXISTS "created_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "submitted_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "last_edited_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "last_sent_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "submitted_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "first_approved_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "last_edited_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "last_sent_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "meta_updated_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "last_submit_error" jsonb,
  ADD COLUMN IF NOT EXISTS "draft_version" integer DEFAULT 0 NOT NULL;

ALTER TABLE "whatsapp_message_templates"
  ALTER COLUMN "meta_template_id" DROP NOT NULL;

CREATE TABLE IF NOT EXISTS "whatsapp_template_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "template_id" uuid NOT NULL REFERENCES "whatsapp_message_templates"("id") ON DELETE CASCADE,
  "workspace_id" uuid NOT NULL REFERENCES "workspace"("id") ON DELETE CASCADE,
  "type" varchar(32) NOT NULL,
  "from_status" varchar(32),
  "to_status" varchar(32),
  "data" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "actor_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "whatsapp_template_events_template_created_idx"
  ON "whatsapp_template_events" ("template_id", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "whatsapp_template_name_locks" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "waba_id" varchar(64) NOT NULL,
  "name" varchar(512) NOT NULL,
  "language" varchar(32) NOT NULL,
  "locked_until" timestamp with time zone NOT NULL,
  "source" varchar(24) NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_template_name_locks_uq"
  ON "whatsapp_template_name_locks" ("waba_id", "name", "language");

CREATE TABLE IF NOT EXISTS "whatsapp_waba_states" (
  "workspace_id" uuid NOT NULL REFERENCES "workspace"("id") ON DELETE CASCADE,
  "waba_id" varchar(64) NOT NULL,
  "name" varchar(255),
  "template_count" integer,
  "template_limit" integer,
  "last_synced_at" timestamp with time zone,
  "last_sync_error" jsonb,
  "token_app_id" varchar(64),
  "insights" jsonb,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("workspace_id", "waba_id")
);

CREATE TABLE IF NOT EXISTS "whatsapp_saved_places" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspace"("id") ON DELETE CASCADE,
  "name" varchar(1024) NOT NULL,
  "address" varchar(1024) NOT NULL,
  "latitude" numeric(9, 6) NOT NULL,
  "longitude" numeric(9, 6) NOT NULL,
  "created_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "whatsapp_saved_places_workspace_idx"
  ON "whatsapp_saved_places" ("workspace_id");

-- Duplicate mirror rows across numbers of one WABA must go before the new
-- unique index can be built. Keeps the lowest channel_id of each group.
DELETE FROM "whatsapp_message_templates" t
  USING "whatsapp_message_templates" k
 WHERE t.workspace_id = k.workspace_id
   AND t.waba_id = k.waba_id
   AND t.name = k.name
   AND t.language = k.language
   AND t.channel_id > k.channel_id
   AND t.status <> 'DRAFT'
   AND k.status <> 'DRAFT'
   AND t.meta_template_id IS NOT NULL
   AND k.meta_template_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_templates_ws_waba_name_lang_uq"
  ON "whatsapp_message_templates" ("workspace_id", "waba_id", "name", "language")
  WHERE "status" <> 'DRAFT';

CREATE INDEX IF NOT EXISTS "whatsapp_templates_ws_waba_name_idx"
  ON "whatsapp_message_templates" ("workspace_id", "waba_id", "name");

DROP INDEX IF EXISTS "whatsapp_templates_channel_name_lang_uq";
