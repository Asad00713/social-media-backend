-- 0120 - WhatsApp campaigns: one approved template to many contacts.
--
-- WHY
-- A WhatsApp campaign is a row in `campaigns` (type 'whatsapp') for its name,
-- status and place in the list. Everything about people and messages is here:
--   whatsapp_campaigns            the number, when it goes, quiet hours
--   whatsapp_campaign_messages    the template and the value of each blank
--   whatsapp_campaign_sources     who was chosen: tag, contact, file, campaign
--   whatsapp_campaign_runs        one row per send (a repeat has many)
--   whatsapp_campaign_recipients  one row per person, message and run
--   whatsapp_send_ledger          who was messaged when: Meta's moving 24 hours
--   whatsapp_marketing_stops      people who said stop to a WhatsApp account
--   contact_import_members        which contact came from which file
--
-- The unique (run, message, phone) on recipients is what stops one person from
-- getting one message twice. Nothing writes recipients, runs or the ledger
-- yet: the sending work does. They are created now because the audience reads
-- them ("an earlier campaign", "messaged in the last 2 days").
--
-- contact_import_members starts empty: contacts imported before this file do
-- not remember which file they came from.
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. New tables only; no existing row is rewritten. Every statement
-- is IF NOT EXISTS, so a replay is a no-op. The old web and worker never name
-- these tables, so they keep working during the deploy.
--
-- LOCKS AND COST
-- The foreign keys briefly take SHARE ROW EXCLUSIVE on workspace, users,
-- campaigns, contacts, contact_imports, social_media_channels and
-- whatsapp_message_templates, for milliseconds, because the new tables are
-- empty. lock_timeout makes a blocked deploy fail fast and roll back; retry it.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
-- Revert the code. The tables are additive and the old code never reads them.

SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS "whatsapp_campaigns" (
  "campaign_id" uuid PRIMARY KEY REFERENCES "campaigns"("id") ON DELETE CASCADE,
  -- Null once the number is deleted: the campaign and its report stay.
  "channel_id" integer REFERENCES "social_media_channels"("id") ON DELETE SET NULL,
  "waba_id" varchar(64) NOT NULL,
  -- Null until someone chooses when it goes.
  "send_mode" text CHECK ("send_mode" IN ('now', 'later', 'repeat')),
  "start_at" timestamptz,
  "quiet_hours" jsonb NOT NULL DEFAULT '{"enabled":true,"from":"21:00","to":"09:00"}'::jsonb,
  -- Leave out anyone a campaign messaged in the last N days; null = off.
  "skip_recent_days" integer DEFAULT 2 CHECK ("skip_recent_days" BETWEEN 1 AND 30),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "whatsapp_campaigns_waba_idx"
  ON "whatsapp_campaigns" ("waba_id");

CREATE TABLE IF NOT EXISTS "whatsapp_campaign_messages" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "campaign_id" uuid NOT NULL REFERENCES "whatsapp_campaigns"("campaign_id") ON DELETE CASCADE,
  "position" integer NOT NULL CHECK ("position" >= 1),
  -- Null when the template was deleted: the campaign asks for another one.
  "template_id" uuid REFERENCES "whatsapp_message_templates"("id") ON DELETE SET NULL,
  "rules" jsonb NOT NULL DEFAULT '{"blanks":[]}'::jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  UNIQUE ("campaign_id", "position")
);

CREATE TABLE IF NOT EXISTS "whatsapp_campaign_sources" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "campaign_id" uuid NOT NULL REFERENCES "whatsapp_campaigns"("campaign_id") ON DELETE CASCADE,
  "mode" text NOT NULL CHECK ("mode" IN ('include', 'exclude')),
  "kind" text NOT NULL CHECK ("kind" IN ('tag', 'contact', 'file', 'campaign')),
  "tag" varchar(40),
  "contact_id" uuid REFERENCES "contacts"("id") ON DELETE CASCADE,
  "import_id" uuid REFERENCES "contact_imports"("id") ON DELETE CASCADE,
  "source_campaign_id" uuid REFERENCES "campaigns"("id") ON DELETE CASCADE,
  "source_group" text CHECK ("source_group" IN ('read_no_reply', 'replied', 'no_read', 'everyone')),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CHECK (
    ("kind" = 'tag' AND "tag" IS NOT NULL
      AND num_nonnulls("contact_id", "import_id", "source_campaign_id", "source_group") = 0)
    OR ("kind" = 'contact' AND "contact_id" IS NOT NULL
      AND num_nonnulls("tag", "import_id", "source_campaign_id", "source_group") = 0)
    OR ("kind" = 'file' AND "import_id" IS NOT NULL
      AND num_nonnulls("tag", "contact_id", "source_campaign_id", "source_group") = 0)
    OR ("kind" = 'campaign' AND "source_campaign_id" IS NOT NULL AND "source_group" IS NOT NULL
      AND num_nonnulls("tag", "contact_id", "import_id") = 0)
  )
);

-- One row per choice, so adding a list twice changes nothing.
CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_campaign_sources_tag_uq"
  ON "whatsapp_campaign_sources" ("campaign_id", "mode", lower("tag")) WHERE "kind" = 'tag';
CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_campaign_sources_contact_uq"
  ON "whatsapp_campaign_sources" ("campaign_id", "mode", "contact_id") WHERE "kind" = 'contact';
CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_campaign_sources_file_uq"
  ON "whatsapp_campaign_sources" ("campaign_id", "mode", "import_id") WHERE "kind" = 'file';
CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_campaign_sources_campaign_uq"
  ON "whatsapp_campaign_sources" ("campaign_id", "mode", "source_campaign_id", "source_group") WHERE "kind" = 'campaign';
-- The cascades from a deleted contact, file or campaign look rows up by these.
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_sources_contact_idx"
  ON "whatsapp_campaign_sources" ("contact_id") WHERE "contact_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_sources_import_idx"
  ON "whatsapp_campaign_sources" ("import_id") WHERE "import_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_sources_source_idx"
  ON "whatsapp_campaign_sources" ("source_campaign_id") WHERE "source_campaign_id" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "whatsapp_campaign_runs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "campaign_id" uuid NOT NULL REFERENCES "whatsapp_campaigns"("campaign_id") ON DELETE CASCADE,
  "number" integer NOT NULL CHECK ("number" >= 1),
  "planned_at" timestamptz NOT NULL,
  "started_at" timestamptz,
  "finished_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  UNIQUE ("campaign_id", "number")
);

CREATE TABLE IF NOT EXISTS "whatsapp_campaign_recipients" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspace"("id") ON DELETE CASCADE,
  "campaign_id" uuid NOT NULL REFERENCES "whatsapp_campaigns"("campaign_id") ON DELETE CASCADE,
  "run_id" uuid NOT NULL REFERENCES "whatsapp_campaign_runs"("id") ON DELETE CASCADE,
  "message_id" uuid NOT NULL REFERENCES "whatsapp_campaign_messages"("id") ON DELETE CASCADE,
  -- The person as they were: a deleted contact stays in the report.
  "contact_id" uuid REFERENCES "contacts"("id") ON DELETE SET NULL,
  "phone_e164" varchar(32) NOT NULL,
  "name" varchar(255),
  "state" text NOT NULL DEFAULT 'waiting' CHECK ("state" IN
    ('waiting', 'claimed', 'checking', 'held', 'sent', 'delivered', 'read', 'failed', 'skipped')),
  "reason" varchar(64),
  -- The day it is planned for, in the workspace's zone.
  "planned_on" date,
  "attempts" integer NOT NULL DEFAULT 0,
  "meta_message_id" varchar(255),
  "claimed_at" timestamptz,
  "sent_at" timestamptz,
  "delivered_at" timestamptz,
  "read_at" timestamptz,
  "replied_at" timestamptz,
  "failed_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  UNIQUE ("run_id", "message_id", "phone_e164")
);

CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_meta_uq"
  ON "whatsapp_campaign_recipients" ("meta_message_id") WHERE "meta_message_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_state_idx"
  ON "whatsapp_campaign_recipients" ("campaign_id", "state", "planned_on");
-- "Messaged in the last 2 days", and a receipt matched by phone.
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_phone_idx"
  ON "whatsapp_campaign_recipients" ("workspace_id", "phone_e164", "sent_at");
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_contact_idx"
  ON "whatsapp_campaign_recipients" ("contact_id") WHERE "contact_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "whatsapp_campaign_recipients_message_idx"
  ON "whatsapp_campaign_recipients" ("message_id");

CREATE TABLE IF NOT EXISTS "whatsapp_send_ledger" (
  "id" bigserial PRIMARY KEY,
  -- What shares one Meta limit: the business portfolio, or the WhatsApp
  -- account when the portfolio is not known.
  "limit_key" varchar(80) NOT NULL,
  "phone_e164" varchar(32) NOT NULL,
  "sent_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "whatsapp_send_ledger_key_idx"
  ON "whatsapp_send_ledger" ("limit_key", "sent_at", "phone_e164");

CREATE TABLE IF NOT EXISTS "whatsapp_marketing_stops" (
  "waba_id" varchar(64) NOT NULL,
  "phone_e164" varchar(32) NOT NULL,
  "how" text NOT NULL CHECK ("how" IN ('meta', 'typed', 'manual')),
  "stopped_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("waba_id", "phone_e164")
);

CREATE TABLE IF NOT EXISTS "contact_import_members" (
  "import_id" uuid NOT NULL REFERENCES "contact_imports"("id") ON DELETE CASCADE,
  "contact_id" uuid NOT NULL REFERENCES "contacts"("id") ON DELETE CASCADE,
  PRIMARY KEY ("import_id", "contact_id")
);

CREATE INDEX IF NOT EXISTS "contact_import_members_contact_idx"
  ON "contact_import_members" ("contact_id");
