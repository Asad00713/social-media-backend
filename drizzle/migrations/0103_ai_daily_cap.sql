-- 0103 - AI credits: a daily cap beside the monthly one, and 80% / 100% alerts.
--
-- WHY
-- A workspace could burn its whole month of AI credits in an hour: the only
-- limit was monthly, and nobody was told as it ran out. Two changes:
--   workspace_usage.ai_tokens_used_today / ai_tokens_day
--                 credits charged on one UTC day. The app bumps them in the
--                 SAME atomic UPDATE that already bumps
--                 ai_tokens_used_this_month, so the two counters cannot drift.
--                 A row whose ai_tokens_day is not today has spent 0 today;
--                 there is no reset job. ai_tokens_day is NULL until the
--                 first charge after this ships, which reads as "0 today".
--                 The daily LIMIT is not stored: it is derived from the
--                 monthly allowance the app already reads, so it cannot go
--                 stale the way a cached plan column can.
--   ai_usage_alerts
--                 one row per threshold alert sent, the billing_payment_alerts
--                 shape: alert_key is UNIQUE and claimed with INSERT ... ON
--                 CONFLICT DO NOTHING RETURNING, so each threshold alerts
--                 once per period even when two turns cross it together.
--                 Kept apart from notifications, whose rows a user can delete
--                 (deleting the bell must not re-arm the alert).
--   notification_type gains 'ai_usage_alert' for the bell.
-- It does NOT sum ai_usage_log for today: drip charges credits through a path
-- that never writes that log, and the table has no index beyond its key.
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. Additive only: two new columns, one new table, one new enum
-- value. Nothing existing is changed, dropped or rewritten. The old backend
-- never reads the new columns or table, and never writes the new enum value,
-- so applying this before the deploy is safe. Idempotent: IF NOT EXISTS
-- throughout (ADD VALUE IF NOT EXISTS is the 0080 precedent; the value is not
-- used inside this transaction, which is what Postgres forbids).
--
-- LOCKS AND COST
-- `SET LOCAL lock_timeout = '10s'` comes first.
--   ALTER TABLE workspace_usage ADD COLUMN takes ACCESS EXCLUSIVE on
--   workspace_usage until COMMIT, which blocks READS too, and this table is
--   read on every AI call. Both columns are metadata-only on PG 11+ (a NULL
--   column, and NOT NULL with a constant DEFAULT): no table rewrite, no scan,
--   so the lock is held for milliseconds. The timeout is what stops it from
--   queueing behind a long transaction on the still-running old instance and
--   holding every reader behind it.
--   ai_usage_alerts' foreign key takes SHARE ROW EXCLUSIVE on workspace
--   (writes blocked, reads not); the new table is empty, so no scan.
--   ALTER TYPE ... ADD VALUE locks the enum type only.
-- A blocked deploy fails fast and rolls back. Retry the deploy.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
--   DROP TABLE IF EXISTS ai_usage_alerts;
--   ALTER TABLE workspace_usage DROP COLUMN IF EXISTS ai_tokens_used_today,
--                               DROP COLUMN IF EXISTS ai_tokens_day;
-- Revert the code first: the new code reads and writes both columns on every
-- AI charge. The enum value cannot be dropped in Postgres; an unused value is
-- harmless and is left in place.

SET LOCAL lock_timeout = '10s';

ALTER TABLE "workspace_usage"
  ADD COLUMN IF NOT EXISTS "ai_tokens_used_today" integer DEFAULT 0 NOT NULL,
  ADD COLUMN IF NOT EXISTS "ai_tokens_day" date;

CREATE TABLE IF NOT EXISTS "ai_usage_alerts" (
  "id" bigserial PRIMARY KEY,
  "workspace_id" uuid NOT NULL
    REFERENCES "workspace"("id") ON DELETE CASCADE,
  "alert_key" varchar(255) NOT NULL,
  "scope" varchar(8) NOT NULL,
  "threshold" smallint NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "ai_usage_alerts_alert_key_unique" UNIQUE ("alert_key"),
  CONSTRAINT "ai_usage_alerts_scope_check" CHECK ("scope" IN ('day', 'month')),
  CONSTRAINT "ai_usage_alerts_threshold_check" CHECK ("threshold" IN (80, 100))
);

CREATE INDEX IF NOT EXISTS "ai_usage_alerts_workspace_created_idx"
  ON "ai_usage_alerts" ("workspace_id", "created_at" DESC);

ALTER TYPE "public"."notification_type" ADD VALUE IF NOT EXISTS 'ai_usage_alert';
