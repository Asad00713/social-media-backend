// Templates sent outside campaigns (Inbox, test messages) use the same daily
// limit at Meta, so they are counted with the campaigns' own.

import type { DbType } from '../drizzle/db';
import { whatsappSendLedger } from '../drizzle/schema/whatsapp-campaigns.schema';

/** Never throws: the message has gone, and only a count is at stake. */
export async function noteTemplateSent(
  db: Pick<DbType, 'insert'>,
  wabaId: string | null,
  waId: string,
): Promise<void> {
  // A business-scoped id has no phone to count by.
  if (!wabaId || !/^\d+$/.test(waId)) return;
  try {
    await db
      .insert(whatsappSendLedger)
      .values({ limitKey: wabaId, phoneE164: `+${waId}` });
  } catch {
    // The limit is only an estimate until Meta answers.
  }
}
