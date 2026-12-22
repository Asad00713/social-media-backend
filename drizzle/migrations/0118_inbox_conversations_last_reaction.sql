-- 0118 - inbox_conversations.last_reaction_* and last_activity_at.
--
-- WHY
-- WhatsApp shows a reaction in the chat list: react 😂 to an old message and
-- the chat jumps to the top reading "You reacted 😂 to: “…”" at 11:31. A
-- reaction only changes inbox_items.metadata.reactions, which the
-- conversation sync never reads, so the list could not show it. The reaction
-- write (InboxReactionsService) now records the latest reaction here:
--   last_reaction_at          when it was put (ms precision, like last_message_at)
--   last_reaction_emoji       the emoji
--   last_reaction_from_me     the business reacted (actor key 'me')
--   last_reaction_actor_label the reactor's name when we know it, else NULL
--   last_reaction_item_id     the inbox_items row reacted to (no FK: a deleted
--                             item simply shows no reaction; the presenter
--                             joins it and checks it is live)
--   last_reaction_actor_key   who, so a removal clears only its own reaction
-- The conversation sync never writes these, so a resync keeps them.
--
-- last_activity_at = GREATEST(last_message_at, last_reaction_at) is what the
-- list sorts and pages by, and what the row's time shows. It is a GENERATED
-- column on purpose: every writer of last_message_at (the sync, an old
-- process during the deploy, the 0052 backfill shape, test inserts) keeps it
-- right with no code of its own, and it can never be NULL (GREATEST ignores
-- a NULL reaction; last_message_at is NOT NULL). Existing rows get
-- last_message_at, as no reaction is recorded yet.
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. Every statement is IF NOT EXISTS, so a replay is a no-op. No
-- existing value is changed. The old web and worker keep running briefly
-- after this file runs: their inserts and upserts never name the new columns
-- (a generated column must not be named, and they do not), so they keep
-- working, and last_activity_at follows their last_message_at writes.
--
-- LOCKS AND COST
-- The plain ADD COLUMNs are catalog-only. The STORED generated column
-- rewrites inbox_conversations (one row per thread, small next to
-- inbox_items) under ACCESS EXCLUSIVE, held until COMMIT, and the two new
-- indexes are built under it. `SET LOCAL lock_timeout = '10s'` comes first,
-- so a blocked deploy fails fast and rolls back. Retry the deploy.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
-- The old code never reads these columns, so a code revert needs nothing
-- here. To drop them, a NEW migration runs
--   DROP INDEX IF EXISTS inbox_conversations_all_activity_idx;
--   DROP INDEX IF EXISTS inbox_conversations_view_activity_idx;
--   ALTER TABLE inbox_conversations DROP COLUMN IF EXISTS last_activity_at;
--   ALTER TABLE inbox_conversations DROP COLUMN IF EXISTS last_reaction_*;  (each)
-- shipped in the same image as code that no longer reads them.

SET LOCAL lock_timeout = '10s';

ALTER TABLE inbox_conversations
  ADD COLUMN IF NOT EXISTS last_reaction_at timestamptz;
ALTER TABLE inbox_conversations
  ADD COLUMN IF NOT EXISTS last_reaction_emoji text;
ALTER TABLE inbox_conversations
  ADD COLUMN IF NOT EXISTS last_reaction_from_me boolean;
ALTER TABLE inbox_conversations
  ADD COLUMN IF NOT EXISTS last_reaction_actor_label text;
ALTER TABLE inbox_conversations
  ADD COLUMN IF NOT EXISTS last_reaction_item_id uuid;
ALTER TABLE inbox_conversations
  ADD COLUMN IF NOT EXISTS last_reaction_actor_key text;

ALTER TABLE inbox_conversations
  ADD COLUMN IF NOT EXISTS last_activity_at timestamptz NOT NULL
  GENERATED ALWAYS AS (GREATEST(last_message_at, last_reaction_at)) STORED;

-- The list's two orders (All and Later / a status), as the last_message_at
-- indexes 0047 / 0111 built them. Those stay: other reads still sort by
-- last_message_at (contacts, the New message picker).
CREATE INDEX IF NOT EXISTS inbox_conversations_all_activity_idx
  ON inbox_conversations (workspace_id, last_activity_at DESC, id DESC)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS inbox_conversations_view_activity_idx
  ON inbox_conversations (workspace_id, status, last_activity_at DESC, id DESC)
  WHERE archived_at IS NULL;
