// The address book of a WhatsApp Business app number (migration 0113).
//
// Hand-rolled on purpose (no package applies): this is our own table over our
// own channel, written by Meta's `smb_app_state_sync` webhook.
//
// Meta's webhooks arrive late, twice and out of order, so `upsertMany` is ONE
// conditional upsert per batch: a row is only overwritten by an event at
// least as new as the one it holds. No read-then-write.

import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import {
  whatsappContacts,
  type NewWhatsAppContact,
} from '../../drizzle/schema/whatsapp-contacts.schema';
import type { ParsedContact } from '../../channels/services/whatsapp-coexistence-webhook.util';

/** Rows per INSERT: 8 columns each, far under Postgres' 65535 parameter cap. */
const UPSERT_BATCH_SIZE = 500;

@Injectable()
export class WhatsAppContactsRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DbType) {}

  /**
   * Applies contact events to the channel's address book and returns the ones
   * that took effect. An event older than the stored one does not apply; two
   * events for one contact in the same call collapse to the newest (a later
   * one in the list wins a tie), because one INSERT cannot touch a row twice.
   *
   * `remove` clears the names and stamps `removed_at`; `add` clears
   * `removed_at`. `wa_id` / `user_id` are kept when the event carries none.
   */
  async upsertMany(
    channelId: number,
    contacts: ParsedContact[],
  ): Promise<ParsedContact[]> {
    const newest = new Map<string, ParsedContact>();
    for (const c of contacts) {
      const held = newest.get(c.contactKey);
      if (!held || c.at.getTime() >= held.at.getTime()) {
        newest.set(c.contactKey, c);
      }
    }
    const winners = [...newest.values()];
    const applied: ParsedContact[] = [];

    for (let i = 0; i < winners.length; i += UPSERT_BATCH_SIZE) {
      const batch = winners.slice(i, i + UPSERT_BATCH_SIZE);
      const values: NewWhatsAppContact[] = batch.map((c) => ({
        channelId,
        contactKey: c.contactKey,
        waId: c.waId,
        userId: c.userId,
        fullName: c.action === 'remove' ? null : c.fullName,
        firstName: c.action === 'remove' ? null : c.firstName,
        removedAt: c.action === 'remove' ? c.at : null,
        sourceAt: c.at,
      }));
      const rows = await this.db
        .insert(whatsappContacts)
        .values(values)
        .onConflictDoUpdate({
          target: [whatsappContacts.channelId, whatsappContacts.contactKey],
          set: {
            waId: sql`coalesce(excluded.wa_id, ${whatsappContacts.waId})`,
            userId: sql`coalesce(excluded.user_id, ${whatsappContacts.userId})`,
            fullName: sql`excluded.full_name`,
            firstName: sql`excluded.first_name`,
            removedAt: sql`excluded.removed_at`,
            sourceAt: sql`excluded.source_at`,
            updatedAt: sql`now()`,
          },
          setWhere: sql`excluded.source_at >= ${whatsappContacts.sourceAt}`,
        })
        .returning({ contactKey: whatsappContacts.contactKey });

      const took = new Set(rows.map((r) => r.contactKey));
      for (const c of batch) if (took.has(c.contactKey)) applied.push(c);
    }
    return applied;
  }

  /**
   * The saved name of each live contact, by any of the keys asked for: the
   * `contact_key`, the `wa_id` or the `user_id`. A removed contact, or one
   * saved without a name, has no entry.
   */
  async namesFor(
    channelId: number,
    keys: string[],
  ): Promise<Map<string, string>> {
    const wanted = new Set(keys.filter((k) => k !== ''));
    const names = new Map<string, string>();
    if (wanted.size === 0) return names;

    const list = [...wanted];
    const rows = await this.db
      .select({
        contactKey: whatsappContacts.contactKey,
        waId: whatsappContacts.waId,
        userId: whatsappContacts.userId,
        fullName: whatsappContacts.fullName,
      })
      .from(whatsappContacts)
      .where(
        and(
          eq(whatsappContacts.channelId, channelId),
          isNull(whatsappContacts.removedAt),
          isNotNull(whatsappContacts.fullName),
          or(
            inArray(whatsappContacts.contactKey, list),
            inArray(whatsappContacts.waId, list),
            inArray(whatsappContacts.userId, list),
          ),
        ),
      );

    for (const r of rows) {
      if (!r.fullName) continue;
      for (const k of [r.contactKey, r.waId, r.userId]) {
        if (k && wanted.has(k)) names.set(k, r.fullName);
      }
    }
    return names;
  }
}
