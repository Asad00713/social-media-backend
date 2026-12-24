-- 0121 - WhatsApp campaigns: sending, approval and results.
--
-- WHY
-- 0120 made the tables of a draft. Sending one needs, on the campaign: who
-- launched it, when its list was locked, why and until when it is paused, and
-- its approval; on each person: Meta's own id for them, their place in line,
-- when to try again, and the chat their message is in. Three new tables:
--   whatsapp_accounts         one row per WhatsApp account: its daily limit,
--                             what it shares that limit with, and when Meta
--                             last sent us a receipt
--   whatsapp_campaign_events  what happened to a campaign, for its report
--   whatsapp_stop_questions   replies that may mean "stop"; a person decides
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. Every statement is IF NOT EXISTS, so a replay is a no-op. Only
-- nullable columns, or ones with a constant default, are added; no row is
-- rewritten. The old web and worker never name them, so they keep working
-- during the deploy.
--
-- LOCKS AND COST
-- ALTER TABLE takes ACCESS EXCLUSIVE on the 0120 tables for milliseconds. They
-- are empty or nearly so: nothing could send before this file. The foreign keys
-- briefly take SHARE ROW EXCLUSIVE on workspace, users, campaigns,
-- social_media_channels and whatsapp_message_templates. lock_timeout makes a
-- blocked deploy fail fast and roll back; retry it.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
-- Pause every running campaign, then revert the code. The columns and tables
-- are additive and the old code never reads them.

SET LOCAL lock_timeout = '10s';

ALTER TABLE "whatsapp_campaigns"
  ADD COLUMN IF NOT EXISTS "launched_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  -- How many people were confirmed at launch: a scheduled campaign has no
  -- people rows yet, and other campaigns need to plan around it.
  ADD COLUMN IF NOT EXISTS "planned_people" integer NOT NULL DEFAULT 0,
  -- "Start now anyway": quiet hours don't count until then.
  ADD COLUMN IF NOT EXISTS "quiet_off_until" timestamptz,
  ADD COLUMN IF NOT EXISTS "go_first_at" timestamptz,
  -- When the offer ends, whoever is left is left out instead of a pause.
  ADD COLUMN IF NOT EXISTS "leave_out_late" boolean NOT NULL DEFAULT false,
  -- The list was made, just before the first message.
  ADD COLUMN IF NOT EXISTS "locked_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "stopped_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "paused_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "pause_reason" varchar(32),
  ADD COLUMN IF NOT EXISTS "pause_until" timestamptz,
  ADD COLUMN IF NOT EXISTS "pause_code" integer,
  ADD COLUMN IF NOT EXISTS "allowed_again_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "approval" text CHECK ("approval" IN ('asked', 'approved', 'sent_back')),
  ADD COLUMN IF NOT EXISTS "asked_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "asked_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "ask_note" varchar(500),
  -- Null = any Owner or Admin.
  ADD COLUMN IF NOT EXISTS "approver_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "reminded_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "decided_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS "decided_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "decision_note" varchar(500),
  ADD COLUMN IF NOT EXISTS "clicks" integer,
  ADD COLUMN IF NOT EXISTS "clicks_at" timestamptz;

ALTER TABLE "whatsapp_campaign_messages"
  -- What people got before the message was changed for the rest.
  ADD COLUMN IF NOT EXISTS "earlier" jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS "whatsapp_campaigns_channel_idx"
  ON "whatsapp_campaigns" ("channel_id") WHERE "channel_id" IS NOT NULL;

ALTER TABLE "whatsapp_campaign_recipients"
  -- Meta's id for the person. It can differ from the phone we sent to (Brazil,
  -- Mexico, Argentina), and replies and receipts carry this one.
  ADD COLUMN IF NOT EXISTS "wa_id" varchar(32),
  ADD COLUMN IF NOT EXISTS "send_order" integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "next_try_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "error_code" integer,
  ADD COLUMN IF NOT EXISTS "stopped_at" timestamptz,
  -- The Inbox chat the message is in; null until it is written there.
  ADD COLUMN IF NOT EXISTS "thread_key" text,
  -- The template this person got: it can change for the rest.
  ADD COLUMN IF NOT EXISTS "template_id" uuid REFERENCES "whatsapp_message_templates"("id") ON DELETE SET NULL;

-- The next people to send to.
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_due_idx"
  ON "whatsapp_campaign_recipients" ("campaign_id", "send_order") WHERE "state" = 'waiting';
-- Messages with no answer from Meta yet, and ones not in the Inbox yet.
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_open_idx"
  ON "whatsapp_campaign_recipients" ("claimed_at") WHERE "state" IN ('claimed', 'checking', 'held');
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_no_chat_idx"
  ON "whatsapp_campaign_recipients" ("sent_at") WHERE "thread_key" IS NULL AND "sent_at" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_wa_id_idx"
  ON "whatsapp_campaign_recipients" ("workspace_id", "wa_id") WHERE "wa_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_thread_idx"
  ON "whatsapp_campaign_recipients" ("workspace_id", "thread_key") WHERE "thread_key" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_template_idx"
  ON "whatsapp_campaign_recipients" ("template_id") WHERE "template_id" IS NOT NULL;

ALTER TABLE "whatsapp_marketing_stops"
  -- The reply that said stop, so the chat can show it there and offer Undo.
  ADD COLUMN IF NOT EXISTS "message_id" varchar(255);

CREATE TABLE IF NOT EXISTS "whatsapp_accounts" (
  "waba_id" varchar(64) PRIMARY KEY,
  -- The business portfolio, or null while Meta hasn't told: then the account
  -- counts its own limit.
  "limit_key" varchar(80),
  -- Null with is_unlimited false = Meta hasn't told.
  "per_day" integer,
  "is_unlimited" boolean NOT NULL DEFAULT false,
  "last_receipt_at" timestamptz,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "whatsapp_accounts_limit_key_idx"
  ON "whatsapp_accounts" ("limit_key") WHERE "limit_key" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "whatsapp_campaign_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "campaign_id" uuid NOT NULL REFERENCES "whatsapp_campaigns"("campaign_id") ON DELETE CASCADE,
  "type" varchar(32) NOT NULL,
  "data" jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Null = Meta or Schedura did it.
  "actor_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "whatsapp_campaign_events_campaign_idx"
  ON "whatsapp_campaign_events" ("campaign_id", "created_at");

CREATE TABLE IF NOT EXISTS "whatsapp_stop_questions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspace"("id") ON DELETE CASCADE,
  "channel_id" integer NOT NULL REFERENCES "social_media_channels"("id") ON DELETE CASCADE,
  "campaign_id" uuid NOT NULL REFERENCES "whatsapp_campaigns"("campaign_id") ON DELETE CASCADE,
  "phone_e164" varchar(32) NOT NULL,
  "message_id" varchar(255) NOT NULL,
  "asked_at" timestamptz NOT NULL DEFAULT now(),
  "answer" text CHECK ("answer" IN ('stop', 'keep')),
  "answered_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "answered_at" timestamptz,
  UNIQUE ("channel_id", "message_id")
);

CREATE INDEX IF NOT EXISTS "whatsapp_stop_questions_person_idx"
  ON "whatsapp_stop_questions" ("workspace_id", "phone_e164");
