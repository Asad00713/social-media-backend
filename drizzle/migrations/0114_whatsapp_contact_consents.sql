-- 0114 - whatsapp_contact_consents: who confirmed that a contact agreed to
--        receive WhatsApp messages from a business, and when.
--
-- WHY
-- A business can start a conversation with a number that never wrote to it
-- (the inbox "New message"). WhatsApp requires the recipient to have opted in,
-- so the first message to a new number needs the sender to confirm it, once.
-- That confirmation is kept per channel and contact so it is asked once, and
-- so there is a record of who gave it and when. `contact_key` is the E.164
-- digits without `+` (the `wa_id` shape). The FIRST confirmation wins: a later
-- one never overwrites who or when.
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. A NEW table only: no existing table, row or index is touched,
-- nothing is deleted. Every statement is IF NOT EXISTS, so a replay is a
-- no-op. The old backend never reads or writes the table, so applying this
-- before the deploy is safe. The foreign key to social_media_channels cascades
-- (a hard-deleted channel takes its consents with it); the one to users is
-- SET NULL, so removing a user keeps the consent record.
--
-- LOCKS AND COST
-- CREATE TABLE takes no lock on existing data. The foreign keys briefly take
-- SHARE ROW EXCLUSIVE on social_media_channels and users while they are added,
-- for milliseconds, because the new table is empty and there is nothing to
-- validate. `SET LOCAL lock_timeout = '10s'` still comes first, so a blocked
-- deploy fails fast and rolls back. Retry the deploy.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
-- Revert the code. The table is additive and unused by the old code, so it may
-- stay; it is never dropped by a rollback.

SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS "whatsapp_contact_consents" (
  "channel_id" integer NOT NULL REFERENCES "social_media_channels"("id") ON DELETE CASCADE,
  "contact_key" varchar(255) NOT NULL,
  "consented_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "consented_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("channel_id", "contact_key")
);
