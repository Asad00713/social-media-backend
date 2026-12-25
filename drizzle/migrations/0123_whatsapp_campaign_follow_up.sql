-- 0123 - WhatsApp campaigns: follow-up messages, and campaigns that repeat.
--
-- WHY
-- 0120 made room for several messages and several runs; this adds what they
-- need. A follow-up (position 2 to 5) has a gap in days and who gets it. A
-- repeating campaign has its days on the wall clock, and each of its times is
-- a row in whatsapp_campaign_runs that can be skipped, or changed alone.
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. Every statement is IF NOT EXISTS, so a replay is a no-op. Only
-- nullable columns are added; no row is rewritten. The old web and worker
-- never name them and can't make a follow-up or a repeat, so they keep working
-- during the deploy.
--
-- LOCKS AND COST
-- ALTER TABLE takes ACCESS EXCLUSIVE on three small tables for milliseconds.
-- lock_timeout makes a blocked deploy fail fast and roll back; retry it.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
-- End every repeating campaign and every one with a follow-up, then revert the
-- code: the old sender would finish them after the first message.

SET LOCAL lock_timeout = '10s';

ALTER TABLE "whatsapp_campaigns"
  -- {"every":"week","weekday":5,"time":"11:00","until":"2027-03-26"}
  ADD COLUMN IF NOT EXISTS "repeat" jsonb,
  -- The first time's day, set at launch: "every 2 weeks" counts from it.
  ADD COLUMN IF NOT EXISTS "repeat_from" date,
  -- The message a pause is about, when the campaign has more than one.
  ADD COLUMN IF NOT EXISTS "pause_message_id" uuid
    REFERENCES "whatsapp_campaign_messages"("id") ON DELETE SET NULL,
  -- "Try again" opened a finished campaign: turns before this are over.
  ADD COLUMN IF NOT EXISTS "reopened_at" timestamptz;

ALTER TABLE "whatsapp_campaign_messages"
  -- Both null on the first message.
  ADD COLUMN IF NOT EXISTS "gap_days" integer CHECK ("gap_days" BETWEEN 1 AND 30),
  ADD COLUMN IF NOT EXISTS "goes_to" text CHECK ("goes_to" IN ('no_reply', 'read_no_reply')),
  ADD COLUMN IF NOT EXISTS "clicks" integer;

ALTER TABLE "whatsapp_campaign_runs"
  -- What this time says. Null on a coming one = the same as the last.
  ADD COLUMN IF NOT EXISTS "rules" jsonb,
  ADD COLUMN IF NOT EXISTS "skipped_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "skip_reason" text CHECK ("skip_reason" IN ('user', 'missed', 'nobody')),
  ADD COLUMN IF NOT EXISTS "reminded_at" timestamptz;

-- The coming times.
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_runs_coming_idx"
  ON "whatsapp_campaign_runs" ("planned_at") WHERE "started_at" IS NULL AND "skipped_at" IS NULL;
