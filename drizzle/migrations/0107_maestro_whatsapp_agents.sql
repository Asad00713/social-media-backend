-- 0107 - Maestro on WhatsApp through the WhatsApp Agent Platform
--        ("Third-Party Agents"): the per-user agent table, plus the bell type
--        for a key WhatsApp stopped accepting.
--
-- WHY
-- A user creates an agent in WhatsApp (Settings -> Agents) and pastes its API
-- key into Schedura. A worker long-polls GET /agent/v1/updates with that key
-- and feeds every inbound message into the existing Maestro bridge queue.
--   maestro_whatsapp_agents
--                 one row per connection: the encrypted key and its sha256
--                 fingerprint (both NULL once broken or disconnected -- the
--                 key_matches_status CHECK enforces it), the last next_offset
--                 (bigint: WhatsApp says store it as signed 64-bit), the
--                 connect time (backlog cut-off), the creator's latest
--                 participant id, and poll/error bookkeeping. link_id is the
--                 maestro_channel_links row (channel 'whatsapp', external_id
--                 'wa-agent:<id>') the bridge processor already understands.
--                 Partial uniques: one live row per user, one key per row.
--   notification_type gains 'maestro_bridge_disconnected' for the bell.
--
-- maestro_channel_links and maestro_bridge_threads were created by db:push and
-- have no migration in this repo (account-deletion.service.ts lists them as
-- PUSH_ONLY_TABLES). The new table has a foreign key to links, so both are
-- created here IF NOT EXISTS, with the exact shape of their Drizzle schemas.
-- Where they already exist (prod, local) those statements do nothing.
--
-- The old WhatsApp Cloud API Maestro bridge is NOT touched: its links (keyed
-- by a phone wa_id, not 'wa-agent:') stay exactly as they are.
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. Additive only: new tables, indexes and one enum value.
-- Nothing existing is changed, dropped or rewritten. The old backend never
-- reads the new table or writes the new value, so applying this before the
-- deploy is safe. Idempotent: IF NOT EXISTS throughout, ADD VALUE IF NOT
-- EXISTS (the 0103/0104 precedent; the value is not used inside this
-- transaction, which is what Postgres forbids).
--
-- LOCKS AND COST
-- `SET LOCAL lock_timeout = '10s'` comes first. CREATE TABLE with foreign keys
-- takes SHARE ROW EXCLUSIVE on users (and on workspace / links when those are
-- created here), blocking writes to them for milliseconds; nothing is scanned
-- or rewritten. ALTER TYPE ... ADD VALUE locks the enum type only. A blocked
-- deploy fails fast and rolls back. Retry the deploy.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
--   DROP TABLE IF EXISTS maestro_whatsapp_agents;
-- Revert the code first: the new code polls from and writes this table. Do
-- NOT drop maestro_channel_links / maestro_bridge_threads: the Telegram
-- bridge uses them. The enum value cannot be dropped in Postgres; an unused
-- value is harmless and is left in place.

SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS "maestro_channel_links" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "channel" varchar(16) NOT NULL,
  "external_id" varchar(128) NOT NULL,
  "display_name" text,
  "default_workspace_id" uuid NOT NULL REFERENCES "workspace"("id") ON DELETE CASCADE,
  "conversation_id" uuid,
  "status" varchar(16) DEFAULT 'active' NOT NULL,
  "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "linked_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "maestro_links_channel_external_uniq"
  ON "maestro_channel_links" ("channel", "external_id");

CREATE INDEX IF NOT EXISTS "maestro_links_user_idx"
  ON "maestro_channel_links" ("user_id");

CREATE TABLE IF NOT EXISTS "maestro_bridge_threads" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "workspace_id" uuid NOT NULL REFERENCES "workspace"("id") ON DELETE CASCADE,
  "conversation_id" uuid NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "maestro_bridge_threads_user_ws_uniq"
  ON "maestro_bridge_threads" ("user_id", "workspace_id");

CREATE TABLE IF NOT EXISTS "maestro_whatsapp_agents" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "link_id" uuid NOT NULL REFERENCES "maestro_channel_links"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "api_key_encrypted" text,
  "key_fingerprint" varchar(64),
  "agent_id" varchar(64),
  "creator_participant_id" varchar(128),
  "creator_profile_name" text,
  "poll_offset" bigint,
  "connected_at" timestamp DEFAULT now() NOT NULL,
  "status" varchar(16) DEFAULT 'awaiting_hello' NOT NULL,
  "last_error_code" integer,
  "last_error" text,
  "consecutive_failures" integer DEFAULT 0 NOT NULL,
  "last_polled_at" timestamp,
  "last_inbound_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "maestro_wa_agents_status_check"
    CHECK ("status" IN ('awaiting_hello', 'active', 'broken', 'disconnected')),
  CONSTRAINT "maestro_wa_agents_key_matches_status_check"
    CHECK (("status" IN ('awaiting_hello', 'active')
            AND "api_key_encrypted" IS NOT NULL AND "key_fingerprint" IS NOT NULL)
        OR ("status" IN ('broken', 'disconnected')
            AND "api_key_encrypted" IS NULL AND "key_fingerprint" IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS "maestro_wa_agents_link_uniq"
  ON "maestro_whatsapp_agents" ("link_id");

CREATE UNIQUE INDEX IF NOT EXISTS "maestro_wa_agents_fingerprint_uniq"
  ON "maestro_whatsapp_agents" ("key_fingerprint")
  WHERE "key_fingerprint" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "maestro_wa_agents_user_live_uniq"
  ON "maestro_whatsapp_agents" ("user_id")
  WHERE "status" <> 'disconnected';

CREATE INDEX IF NOT EXISTS "maestro_wa_agents_status_idx"
  ON "maestro_whatsapp_agents" ("status");

ALTER TYPE "public"."notification_type" ADD VALUE IF NOT EXISTS 'maestro_bridge_disconnected';
