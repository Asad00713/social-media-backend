import { sql, type SQL } from 'drizzle-orm';
import { inboxItems } from '../../drizzle/schema/inbox.schema';

/**
 * Imported history (WhatsApp Business app coexistence `history` webhook) is
 * stored as ordinary inbox_items with `metadata.imported = true`. Those rows are
 * old: they must never open a reply window, count as unread / needs-reply, or
 * move a conversation between All and Later (a newer inbound is what wakes a
 * Later-until-reply, so they stay out of `last_inbound_at`). `last_message_at`
 * may still move.
 */
export const IMPORTED_METADATA_KEY = 'imported';

/** True only for a literal boolean `imported === true`. */
export function isImportedMetadata(metadata: unknown): boolean {
  if (typeof metadata !== 'object' || metadata === null) return false;
  return (metadata as Record<string, unknown>)[IMPORTED_METADATA_KEY] === true;
}

/** Drizzle predicate on `inbox_items`: the row is NOT imported history. */
export function notImported(): SQL {
  return sql`(${inboxItems.metadata}->>'imported') IS DISTINCT FROM 'true'`;
}

/** The same predicate for the unaliased raw facts query in conversation sync. */
export const NOT_IMPORTED_RAW = sql.raw(
  "(metadata->>'imported') IS DISTINCT FROM 'true'",
);
