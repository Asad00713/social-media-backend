-- 0117 - contact_suppressions: the numbers a workspace deleted from its
--        contacts on purpose, so the known-people mirror does not put them back.
--
-- WHY
-- The known-people sync (insertKnownPeople) inserts every WhatsApp DM chat
-- phone and Business-app phone that has no contacts row. Deleting a contact
-- removes only its contacts row; its chat and consents stay (D15). So without
-- a record of the delete, the next sync brings the person back, and editing a
-- contact's phone brings the old number back as a new contact. A row here
-- means "this workspace removed this E.164 from its contacts". Delete and a
-- phone-changing edit write it; a manual add, an edit to that number, or an
-- import row with that number removes it again (the user re-added it).
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. One NEW table; no existing row is rewritten or deleted. Every
-- statement is IF NOT EXISTS, so a replay is a no-op. Deleting a workspace
-- cascades to its suppressions, exactly as it does to its contacts (0116).
--
-- LOCKS AND COST
-- CREATE TABLE takes no lock on existing data. The foreign key briefly takes
-- SHARE ROW EXCLUSIVE on workspace while it is added, for milliseconds,
-- because the new table is empty. `SET LOCAL lock_timeout = '10s'` comes
-- first, so a blocked deploy fails fast and rolls back. Retry the deploy.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
-- Revert the code. The table is additive and the old code never reads it, so
-- it may stay; it is never dropped by a rollback.

SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS "contact_suppressions" (
  "workspace_id" uuid NOT NULL REFERENCES "workspace"("id") ON DELETE CASCADE,
  "phone_e164" varchar(16) NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("workspace_id", "phone_e164")
);
