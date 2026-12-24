-- 0122 - notification_type gains 'whatsapp_campaign_update' for the bell
--        (approval asked / given / sent back, a WhatsApp campaign paused,
--        allowed again or finished).
--
-- Kept in its own file, alone (the 0110 precedent): the new value must not be
-- used in the same transaction that adds it, which is what Postgres forbids.
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. Additive and idempotent: ADD VALUE IF NOT EXISTS. The old
-- backend never writes the value, so applying this before the deploy is safe.
--
-- LOCKS AND COST
-- ALTER TYPE ... ADD VALUE locks the enum type only, for milliseconds; no
-- table is locked, scanned or rewritten. lock_timeout makes a blocked deploy
-- fail fast and roll back; retry it.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
-- Revert the code first. The enum value cannot be dropped in Postgres; an
-- unused value is harmless and is left in place.

SET LOCAL lock_timeout = '10s';

ALTER TYPE "public"."notification_type" ADD VALUE IF NOT EXISTS 'whatsapp_campaign_update';
