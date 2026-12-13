-- 0106 - Marketing contact sync to Sender.net: opt-out columns, contacts, runs.
--
-- WHY
-- Every eligible user is mirrored into Sender.net (the marketing ESP) by a
-- diff-based sync (src/marketing/). Three things are stored:
--   users.marketing_opt_out_at / marketing_opt_out_source
--                 NULL = subscribed (every user starts subscribed). Set by
--                 the user's own toggle ('user'), by the hourly reverse sync
--                 when Sender reports an unsubscribe / bounce / spam report
--                 ('sender'), or by an admin ('admin').
--   marketing_contacts
--                 what was last pushed per user: the email AS PUSHED (account
--                 deletion anonymises users.email, so this copy is what
--                 deletes the right subscriber), a payload hash for the diff,
--                 a status, the Sender subscriber id, the consecutive failed
--                 attempts and when the last one ran (the slow retry
--                 cadence), and resubscribe_requested_at, written only by the
--                 user's re-opt-in. A deleted account's row is DELETED once
--                 Sender confirms the delete. user_id is deliberately NOT a foreign
--                 key: the row must outlive a hard delete of the user.
--   marketing_sync_runs
--                 one row per push / reverse run, for the admin status card.
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. Additive only: two nullable columns, two new tables. Nothing
-- existing is changed, dropped or rewritten. The old backend never reads the
-- new columns or tables, so applying this before the deploy is safe.
-- Idempotent: IF NOT EXISTS throughout; the CHECK on users is added inside a
-- DO block that looks it up in pg_constraint first.
--
-- LOCKS AND COST
-- `SET LOCAL lock_timeout = '10s'` comes first.
--   ALTER TABLE users ADD COLUMN takes ACCESS EXCLUSIVE on users until
--   COMMIT, which blocks every sign-in and every authenticated request. Both
--   columns are nullable with no default: metadata-only on PG 11+, no rewrite,
--   no scan, so the lock is held for milliseconds. The CHECK is added NOT
--   VALID, so it scans nothing either (every existing row is NULL and passes
--   anyway; new writes are checked). The timeout stops the ALTER queueing
--   behind a long transaction on the still-running old instance and holding
--   every request behind it.
--   The two new tables have no foreign keys, so no other table is locked.
-- A blocked deploy fails fast and rolls back. Retry the deploy.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
--   DROP TABLE IF EXISTS marketing_sync_runs;
--   DROP TABLE IF EXISTS marketing_contacts;
--   ALTER TABLE users DROP CONSTRAINT IF EXISTS users_marketing_opt_out_source_check,
--                     DROP COLUMN IF EXISTS marketing_opt_out_source,
--                     DROP COLUMN IF EXISTS marketing_opt_out_at;
-- Revert the code first: the new code reads both columns on every sync run
-- and on GET /users/me/marketing-emails. Dropping marketing_contacts loses
-- the stored emails, so deleted users could no longer be removed from Sender;
-- export it first if Sender still holds subscribers.

SET LOCAL lock_timeout = '10s';

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "marketing_opt_out_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "marketing_opt_out_source" varchar(16);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'users_marketing_opt_out_source_check'
       AND conrelid = 'users'::regclass
  ) THEN
    ALTER TABLE "users"
      ADD CONSTRAINT "users_marketing_opt_out_source_check"
      CHECK ("marketing_opt_out_source" IS NULL
             OR "marketing_opt_out_source" IN ('user', 'sender', 'admin'))
      NOT VALID;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "marketing_contacts" (
  "user_id" uuid PRIMARY KEY,
  "email" varchar(255) NOT NULL,
  "sender_subscriber_id" varchar(64),
  "payload_hash" char(64),
  "status" varchar(16) DEFAULT 'pending' NOT NULL,
  "resubscribe_requested_at" timestamp with time zone,
  "last_synced_at" timestamp with time zone,
  "last_attempt_at" timestamp with time zone,
  "last_error" text,
  "attempts" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "marketing_contacts_status_check"
    CHECK ("status" IN ('pending', 'synced', 'failed', 'removed'))
);

CREATE INDEX IF NOT EXISTS "marketing_contacts_email_idx"
  ON "marketing_contacts" ("email");

CREATE TABLE IF NOT EXISTS "marketing_sync_runs" (
  "id" bigserial PRIMARY KEY,
  "kind" varchar(16) NOT NULL,
  "started_at" timestamp with time zone DEFAULT now() NOT NULL,
  "finished_at" timestamp with time zone,
  "status" varchar(16) DEFAULT 'running' NOT NULL,
  "pushed" integer DEFAULT 0 NOT NULL,
  "failed" integer DEFAULT 0 NOT NULL,
  "error" text,
  CONSTRAINT "marketing_sync_runs_kind_check"
    CHECK ("kind" IN ('push', 'reverse')),
  CONSTRAINT "marketing_sync_runs_status_check"
    CHECK ("status" IN ('running', 'ok', 'partial', 'failed'))
);

CREATE INDEX IF NOT EXISTS "marketing_sync_runs_kind_started_idx"
  ON "marketing_sync_runs" ("kind", "started_at" DESC);
