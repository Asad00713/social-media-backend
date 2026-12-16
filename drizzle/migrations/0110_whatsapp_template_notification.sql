-- 0110 - notification_type gains 'whatsapp_template_update' for the bell
--        (a WhatsApp template approved / rejected / paused / disabled /
--        recategorised by Meta).
--
-- Kept in its own file, alone (the 0104 precedent): the new value must not be
-- used in the same transaction that adds it, which is what Postgres forbids.
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. Additive and idempotent: ADD VALUE IF NOT EXISTS (the
-- 0080 / 0103 / 0104 / 0107 precedent). The old backend never writes the
-- value, so applying this before the deploy is safe.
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
-- Revert the code first: the new code writes 'whatsapp_template_update'. The
-- enum value cannot be dropped in Postgres; an unused value is harmless and
-- is left in place.

SET LOCAL lock_timeout = '10s';

ALTER TYPE "public"."notification_type" ADD VALUE IF NOT EXISTS 'whatsapp_template_update';
