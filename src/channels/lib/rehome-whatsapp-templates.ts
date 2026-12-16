import { sql } from 'drizzle-orm';
import type { DbOrTx } from '../../drizzle/db';

/**
 * A WABA's template rows live once per workspace+WABA, on its lowest/acting
 * channel, and `whatsapp_message_templates.channel_id` cascades on delete.
 * Before that channel's row is hard-deleted, its template rows move to the
 * lowest id among the OTHER WhatsApp channels of the same workspace whose
 * `metadata.wabaId` is the row's WABA. Drafts, history and attribution then
 * survive; only the WABA's last number takes them with it (the cascade).
 *
 * Run it in the same transaction as the delete, before it. Returns the
 * number of rows moved.
 */
export async function rehomeWhatsAppTemplates(
  executor: DbOrTx,
  channelId: number,
): Promise<number> {
  const heir = sql`
    SELECT min(c.id)
      FROM social_media_channels c
     WHERE c.workspace_id = t.workspace_id
       AND c.id <> ${channelId}
       AND c.platform = 'whatsapp'
       AND c.metadata->>'wabaId' = t.waba_id
  `;
  const result = await executor.execute(sql`
    UPDATE whatsapp_message_templates AS t
       SET channel_id = (${heir})
     WHERE t.channel_id = ${channelId}
       AND (${heir}) IS NOT NULL
  `);
  return result.rowCount ?? 0;
}
