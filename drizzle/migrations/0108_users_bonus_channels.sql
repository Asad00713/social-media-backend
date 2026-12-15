-- 0108 - users.bonus_channels: extra channel slots an operator grants an
--        account without changing its plan.
--
-- WHY
-- The owner wants to give one Free customer 5 channels with no paid
-- features and no X. A Free account has no subscription, so it cannot hold
-- channel add-ons, and moving it to a paid plan would unlock X and every
-- paid feature. bonus_channels adds slots to the channel ceiling only:
--   ceiling = plan channels + add-on channels + bonus_channels
-- and the bonus counts ONLY while the account's entitled plan is FREE
-- (AccountChannelsService.limitForUser, accountChannelCeiling). On a paid
-- plan it is ignored and counts again if the account falls back to FREE.
-- It never unlocks a paid-only platform: that gate reads the plan only.
-- Set by hand by an operator; no code path writes it.
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. Additive only: one column with a constant default and one
-- CHECK. Nothing existing is changed, dropped or rewritten. Every existing
-- row reads 0, which is today's ceiling exactly. The old backend never reads
-- the column, so applying this before the deploy is safe. Idempotent: ADD
-- COLUMN IF NOT EXISTS, and the CHECK is added inside a DO block that looks
-- it up in pg_constraint first.
--
-- LOCKS AND COST
-- `SET LOCAL lock_timeout = '10s'` comes first.
--   ALTER TABLE users ADD COLUMN takes ACCESS EXCLUSIVE on users until
--   COMMIT, which blocks every sign-in and every authenticated request. A
--   NOT NULL column with a constant DEFAULT is metadata-only on PG 11+: no
--   rewrite, no scan, so the lock is held for milliseconds. The CHECK is
--   added NOT VALID, so it scans nothing either (every existing row is 0 and
--   passes anyway; new writes are checked). The timeout stops the ALTER
--   queueing behind a long transaction on the still-running old instance and
--   holding every request behind it.
-- A blocked deploy fails fast and rolls back. Retry the deploy.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
--   ALTER TABLE users DROP CONSTRAINT IF EXISTS users_bonus_channels_non_negative,
--                     DROP COLUMN IF EXISTS bonus_channels;
-- Revert the code first: the new code reads the column on every channel
-- limit check of a FREE account. Dropping it takes the granted slots away:
-- new connects are refused over the plan's ceiling, and the next billing
-- change locks the channels above it (locked, not disconnected: they keep
-- their tokens, history and scheduled posts).

SET LOCAL lock_timeout = '10s';

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "bonus_channels" integer DEFAULT 0 NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'users_bonus_channels_non_negative'
       AND conrelid = 'users'::regclass
  ) THEN
    ALTER TABLE "users"
      ADD CONSTRAINT "users_bonus_channels_non_negative"
      CHECK ("bonus_channels" >= 0)
      NOT VALID;
  END IF;
END $$;
