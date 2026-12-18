-- 0111 - whatsapp_contacts: the address book of a WhatsApp Business app
--        number, kept up to date by Meta's `smb_app_state_sync` webhook.
--
-- WHY
-- A business that connects the number it already uses in the WhatsApp Business
-- app (coexistence) has names saved in that app. Meta sends them once (the
-- contacts sync) and again whenever one is added, edited or removed. The names
-- must reach messages that arrive AFTER the sync, and a contact list of
-- thousands has no row to live in, so it gets a table of its own. One row per
-- channel and contact: `contact_key` is the digits of the wa_id, or the
-- business-scoped user id when Meta sends no phone number.
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. A NEW table and a NEW index on it: no existing table, row or
-- index is touched, nothing is deleted. Every statement is IF NOT EXISTS, so a
-- replay is a no-op. The old backend never reads or writes the table, so
-- applying this before the deploy is safe. The foreign key to
-- social_media_channels cascades, so a hard-deleted channel takes its contacts
-- with it.
--
-- LOCKS AND COST
-- CREATE TABLE takes no lock on existing data. The foreign key briefly takes
-- SHARE ROW EXCLUSIVE on social_media_channels while it is added, for
-- milliseconds, because the new table is empty and there is nothing to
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

CREATE TABLE IF NOT EXISTS "whatsapp_contacts" (
  "channel_id" integer NOT NULL REFERENCES "social_media_channels"("id") ON DELETE CASCADE,
  "contact_key" varchar(255) NOT NULL,
  "wa_id" varchar(32),
  "user_id" varchar(255),
  "full_name" varchar(255),
  "first_name" varchar(255),
  "removed_at" timestamptz,
  "source_at" timestamptz NOT NULL,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("channel_id", "contact_key")
);

CREATE INDEX IF NOT EXISTS "whatsapp_contacts_user_id_idx"
  ON "whatsapp_contacts" ("channel_id", "user_id")
  WHERE "user_id" IS NOT NULL;
