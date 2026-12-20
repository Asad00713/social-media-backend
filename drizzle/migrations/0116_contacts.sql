-- 0116 - contacts and contact_imports: a workspace's own address book, and the
--        record of each file imported into it.
--
-- WHY
-- A workspace needs people it can message that it saved itself: added by hand,
-- imported from a CSV or vCard file, or kept from the inbox. One row per
-- person per workspace, identified by an E.164 phone and/or an email. An
-- import is recorded in `contact_imports` (file, counts, and the opt-in
-- attestation the importer gave, if any), so there is a record of who vouched
-- for which numbers. `whatsapp_contact_consents` gains `source` ('dialog' for
-- the confirmation asked in New message, 'import' for one recorded by an
-- import) and `import_id`, so an import consent can be traced to its file.
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. Two NEW tables and two columns with defaults on an existing
-- table; no row is rewritten or deleted. Every statement is IF NOT EXISTS or
-- guarded, so a replay is a no-op. The new consent columns default
-- ('dialog', NULL), so the old INSERT in recordConsent still works unchanged.
-- Deleting a workspace cascades to its contacts and imports; deleting a user
-- or an opt-in channel is SET NULL, so the rows stay. A deleted import clears
-- `import_id` on its consents and keeps them. The CHECK on contact_imports
-- only forbids a channel WITHOUT the attestation, so a channel's SET NULL
-- (attestation kept) is never refused. 'google' is deliberately not an allowed
-- contacts.source.
--
-- LOCKS AND COST
-- CREATE TABLE takes no lock on existing data. The foreign keys briefly take
-- SHARE ROW EXCLUSIVE on workspace, users and social_media_channels while they
-- are added, for milliseconds, because the new tables are empty. ALTER TABLE
-- whatsapp_contact_consents takes ACCESS EXCLUSIVE, but both ADD COLUMNs are
-- catalog-only (constant default, nullable column) and the CHECK is added on a
-- table that holds only the default 'dialog'. `SET LOCAL lock_timeout = '10s'`
-- comes first, so a blocked deploy fails fast and rolls back. Retry the
-- deploy.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
-- Revert the code. The tables and columns are additive and the old code never
-- reads them, so they may stay; they are never dropped by a rollback.

SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS "contact_imports" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspace"("id") ON DELETE CASCADE,
  "user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "file_name" varchar(255) NOT NULL,
  "format" text NOT NULL CHECK ("format" IN ('csv','vcard')),
  "is_google" boolean NOT NULL DEFAULT false,
  "opt_in_channel_id" integer REFERENCES "social_media_channels"("id") ON DELETE SET NULL,
  "opt_in_attested_at" timestamptz,
  "total" integer NOT NULL DEFAULT 0,
  "created" integer NOT NULL DEFAULT 0,
  "updated" integer NOT NULL DEFAULT 0,
  "unchanged" integer NOT NULL DEFAULT 0,
  "invalid" integer NOT NULL DEFAULT 0,
  "status" text NOT NULL DEFAULT 'open' CHECK ("status" IN ('open','finished')),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "finished_at" timestamptz,
  -- A channel is never chosen without the attestation. The reverse is allowed:
  -- a deleted channel SET NULLs its id and the attestation stays on record.
  CONSTRAINT "contact_imports_opt_in_chk"
    CHECK ("opt_in_channel_id" IS NULL OR "opt_in_attested_at" IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS "contacts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid NOT NULL REFERENCES "workspace"("id") ON DELETE CASCADE,
  "name" varchar(255),
  "phone_e164" varchar(32),
  "email" varchar(320),
  "tags" text[] NOT NULL DEFAULT '{}',
  "source" text NOT NULL CHECK ("source" IN ('manual','csv','vcard','google_csv','inbox','business_app','new_message')),
  "created_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "contacts_phone_or_email_chk" CHECK ("phone_e164" IS NOT NULL OR "email" IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS "contacts_ws_phone_uq" ON "contacts" ("workspace_id","phone_e164") WHERE "phone_e164" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "contacts_ws_email_uq" ON "contacts" ("workspace_id", lower("email")) WHERE "email" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "contacts_ws_name_idx" ON "contacts" ("workspace_id", lower("name"), "id");
CREATE INDEX IF NOT EXISTS "contacts_tags_gin" ON "contacts" USING gin ("tags");

ALTER TABLE "whatsapp_contact_consents" ADD COLUMN IF NOT EXISTS "source" text NOT NULL DEFAULT 'dialog';
ALTER TABLE "whatsapp_contact_consents" ADD COLUMN IF NOT EXISTS "import_id" uuid REFERENCES "contact_imports"("id") ON DELETE SET NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_contact_consents_source_chk'
                  AND conrelid = 'whatsapp_contact_consents'::regclass) THEN
    ALTER TABLE "whatsapp_contact_consents"
      ADD CONSTRAINT "whatsapp_contact_consents_source_chk" CHECK ("source" IN ('dialog','import'));
  END IF;
END $$;
