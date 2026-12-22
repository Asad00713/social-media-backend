import { sql, type SQL } from 'drizzle-orm';

/**
 * The kind of a message's first attachment, as SQL over its `metadata`
 * column: the first attachment the timeline would show (a known kind with a
 * url), else the kind of an imported message whose media has not arrived
 * (0115). A deleted message keeps its attachments but is no photo: NULL.
 *
 * Shared by the sync's `latest` row (the list snippet) and the presenter's
 * reacted-to message, so "Photo" means the same thing in both.
 */
export function firstAttachmentKindSql(metadata: SQL): SQL {
  return sql`CASE WHEN ${metadata}->>'deletedAt' IS NULL THEN COALESCE(
    (SELECT a->>'kind'
       FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(${metadata}->'attachments') = 'array'
                   THEN ${metadata}->'attachments'
                   ELSE '[]'::jsonb END
            ) WITH ORDINALITY AS e(a, n)
      WHERE jsonb_typeof(a) = 'object'
        AND a->>'kind' IN ('image', 'video', 'audio', 'voice', 'file')
        AND jsonb_typeof(a->'url') = 'string'
      ORDER BY n
      LIMIT 1),
    CASE WHEN ${metadata}->'mediaPlaceholder'->>'kind'
              IN ('image', 'video', 'audio', 'file')
         THEN ${metadata}->'mediaPlaceholder'->>'kind' END
  ) END`;
}
