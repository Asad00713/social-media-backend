-- 0104 - notification_type gains 'role_changed'.
--
-- WHY
-- When an admin or the owner changed a member's role, the member was never
-- told, and their open app kept the old role's UI until a reload (QA #30).
-- The app now sends that member a bell notification of type 'role_changed'
-- (metadata { workspaceId, role, previousRole }); the notifications socket
-- pushes it live, and the client refreshes the member's permissions on it.
-- notification_type is a Postgres enum, so the value has to exist first.
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. Additive only: one new enum value. Nothing existing is
-- changed, dropped or rewritten. The old backend never writes the new value,
-- so applying this before the deploy is safe. Idempotent: ADD VALUE IF NOT
-- EXISTS (the 0080 and 0103 precedent; the value is not used inside this
-- transaction, which is what Postgres forbids).
--
-- LOCKS AND COST
-- ALTER TYPE ... ADD VALUE locks the enum type only, for milliseconds; no
-- table is locked, scanned or rewritten. `SET LOCAL lock_timeout = '10s'`
-- still comes first, so a blocked deploy fails fast and rolls back. Retry
-- the deploy.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
-- Revert the code first: the new code writes 'role_changed' on every role
-- change. The enum value cannot be dropped in Postgres; an unused value is
-- harmless and is left in place.

SET LOCAL lock_timeout = '10s';

ALTER TYPE "public"."notification_type" ADD VALUE IF NOT EXISTS 'role_changed';
