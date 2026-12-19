-- 0115 - inbox_conversations.is_group and inbox_conversations.last_attachment_kind.
--        (Plan: 2026-12-19-inbox-chat-polish.md, BE-A.)
--
-- WHY
-- is_group: a conversation with several people in it (today: a Discord
-- server channel). The list shows "Maya: hi" and a `#` avatar for it instead
-- of the last speaker's face. The sync writes it from the same Discord guild
-- facts it already titles the channel with (a guildId, not a /ask DM).
-- last_attachment_kind: the kind of the latest message's first attachment
-- ('image' | 'video' | 'audio' | 'voice' | 'file'), so an image-only message
-- reads "Photo" in the list instead of an empty line. Stored beside
-- last_snippet because the list never loads the latest item (reading it per
-- row would sort every item of every listed thread on each page load).
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT, no
-- CONCURRENTLY. Idempotent: ADD COLUMN IF NOT EXISTS; each UPDATE touches
-- only rows still at the default (is_group = false / kind IS NULL) and only
-- sets a value it found, so a second run changes nothing.
--
-- The old web and worker keep running briefly after this file runs. They do
-- not write either column: their inserts take the defaults (false / NULL) and
-- their upserts leave the columns as they are. The next sync by the new code
-- writes both.
--
-- LOCKS AND COST
-- ADD COLUMN with a constant default is metadata-only (no table rewrite), but
-- takes an ACCESS EXCLUSIVE lock on inbox_conversations held until COMMIT, so
-- the backfills run under it. Both are narrow:
--   * is_group: Discord conversations only, one EXISTS probe each on the
--     (workspace_id, thread_key, platform_created_at) index.
--   * last_attachment_kind: only conversations whose last_snippet is empty
--     (the rows the owner sees as blank); a row whose latest message has text
--     gets its kind on its next sync. One LATERAL latest-item lookup each.
-- `SET LOCAL lock_timeout = '10s'` comes first, so a blocked deploy fails fast
-- and rolls back. Retry the deploy.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
-- The old code never reads either column, so a code revert needs nothing
-- here. To drop them, a NEW migration runs
--   ALTER TABLE inbox_conversations DROP COLUMN IF EXISTS is_group;
--   ALTER TABLE inbox_conversations DROP COLUMN IF EXISTS last_attachment_kind;
-- shipped in the same image as code that no longer reads them.

SET LOCAL lock_timeout = '10s';

ALTER TABLE inbox_conversations
  ADD COLUMN IF NOT EXISTS is_group boolean NOT NULL DEFAULT false;

ALTER TABLE inbox_conversations
  ADD COLUMN IF NOT EXISTS last_attachment_kind text;

-- A Discord guild channel: an item in the thread carries a guildId and is not
-- a /ask question (that one lives in the asker's DM). Mirrors the sync's dg.
UPDATE inbox_conversations c
   SET is_group = true
 WHERE c.is_group = false
   AND c.platform = 'discord'
   AND c.kind <> 'comment_thread'
   AND EXISTS (
     SELECT 1 FROM inbox_items i
      WHERE i.workspace_id = c.workspace_id
        AND i.thread_key = c.thread_key
        AND i.platform = 'discord'
        AND NULLIF(i.metadata->>'guildId', '') IS NOT NULL
        AND (i.metadata->>'source') IS DISTINCT FROM 'slash:ask'
   );

-- The latest item (the sync's order) and its first valid attachment kind,
-- else the kind of an imported message whose media has not arrived. A
-- deleted message (soft delete keeps its attachments) has no kind.
WITH k AS (
  SELECT c.id,
         (SELECT CASE WHEN i.metadata->>'deletedAt' IS NULL THEN COALESCE(
                   (SELECT a->>'kind'
                      FROM jsonb_array_elements(
                             CASE WHEN jsonb_typeof(i.metadata->'attachments') = 'array'
                                  THEN i.metadata->'attachments'
                                  ELSE '[]'::jsonb END
                           ) WITH ORDINALITY AS e(a, n)
                     WHERE jsonb_typeof(a) = 'object'
                       AND a->>'kind' IN ('image', 'video', 'audio', 'voice', 'file')
                       AND jsonb_typeof(a->'url') = 'string'
                     ORDER BY n
                     LIMIT 1),
                   CASE WHEN i.metadata->'mediaPlaceholder'->>'kind'
                             IN ('image', 'video', 'audio', 'file')
                        THEN i.metadata->'mediaPlaceholder'->>'kind' END
                 ) END
            FROM inbox_items i
           WHERE i.workspace_id = c.workspace_id
             AND i.thread_key = c.thread_key
           ORDER BY i.is_hidden, i.platform_created_at DESC, i.id DESC
           LIMIT 1) AS kind
    FROM inbox_conversations c
   WHERE c.last_attachment_kind IS NULL
     AND (c.last_snippet IS NULL OR btrim(c.last_snippet) = '')
)
UPDATE inbox_conversations c
   SET last_attachment_kind = k.kind
  FROM k
 WHERE c.id = k.id
   AND k.kind IS NOT NULL;
