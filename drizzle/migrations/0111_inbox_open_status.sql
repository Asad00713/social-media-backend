-- 0111 - Inbox conversations have two statuses, 'open' and 'later'. Done is gone.
--        Every 'to_reply' and 'done' conversation becomes 'open', the All tab.
--        (Spec: 2026-12-17-inbox-live-tabs-mentions-design.md, Part 3.)
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. Idempotent: the constraint is dropped and re-added with the
-- same definition, the UPDATE touches nothing the second time, and the index
-- is IF NOT EXISTS.
--
-- The old web and worker keep running for a short time after this file runs
-- and still write 'to_reply' / 'done'. The check therefore still allows both;
-- the new code reads any status other than 'later' as 'open', so such a row
-- is listed and counted in All and rewritten to 'open' on its next sync. A
-- later migration (0112) re-runs the UPDATE and narrows the check to
-- ('open', 'later') once the new frontend is live.
--
-- The done_by_user_id / done_at / done_via columns are KEPT and no longer
-- read or written (history is never thrown away).
--
-- LOCKS AND COST
-- The first ALTER TABLE takes an ACCESS EXCLUSIVE lock on inbox_conversations
-- and the transaction holds it until COMMIT, so READS as well as writes of the
-- table wait for the whole file: the constraint scan, the UPDATE (it rewrites
-- every row not in Later) and the index build (not CONCURRENTLY: the migrator
-- runs in a transaction). The owner checks the prod row count first
-- (SELECT status, count(*) FROM inbox_conversations GROUP BY status); at a
-- few thousand rows the whole file holds the lock for well under a second.
-- `SET LOCAL lock_timeout = '10s'` comes first, so a blocked deploy fails fast
-- and rolls back. Retry the deploy.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
-- The boot migrator applies migrations when the image starts, and the old
-- code does not know 'open' (its To reply tab would be empty). So the revert
-- PR itself must ADD a new migration running
--   UPDATE inbox_conversations SET status = 'to_reply' WHERE status = 'open';
--   ALTER TABLE inbox_conversations ALTER COLUMN status SET DEFAULT 'to_reply';
-- and ship it in the same image as the reverted code. Never edit this file.
-- The index can stay.

SET LOCAL lock_timeout = '10s';

ALTER TABLE inbox_conversations DROP CONSTRAINT IF EXISTS inbox_conversations_status_chk;
ALTER TABLE inbox_conversations ADD CONSTRAINT inbox_conversations_status_chk
  CHECK (status IN ('open', 'later', 'to_reply', 'done'));

UPDATE inbox_conversations SET status = 'open', updated_at = now()
 WHERE status IN ('to_reply', 'done');

ALTER TABLE inbox_conversations ALTER COLUMN status SET DEFAULT 'open';

-- All lists `status <> 'later'` newest first; the status-led view index
-- cannot serve that order.
CREATE INDEX IF NOT EXISTS inbox_conversations_all_idx
  ON inbox_conversations (workspace_id, last_message_at DESC, id DESC)
  WHERE archived_at IS NULL;
