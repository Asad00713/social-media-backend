import {
  index,
  integer,
  pgTable,
  primaryKey,
  timestamp,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { socialMediaChannels } from './channels.schema';

/**
 * Contacts of a WhatsApp Business app number (migration 0113), synced by
 * Meta's `smb_app_state_sync` webhook. One row per channel and contact.
 *
 * `contact_key` is the digits of the wa_id, else the business-scoped user id.
 * A removed contact keeps its row (`removed_at`, names cleared) so an older
 * event that arrives late cannot bring it back: a write only applies when its
 * `source_at` is at least as new as the stored one.
 */
export const whatsappContacts = pgTable(
  'whatsapp_contacts',
  {
    channelId: integer('channel_id')
      .notNull()
      .references(() => socialMediaChannels.id, { onDelete: 'cascade' }),
    contactKey: varchar('contact_key', { length: 255 }).notNull(),
    waId: varchar('wa_id', { length: 32 }),
    userId: varchar('user_id', { length: 255 }),
    fullName: varchar('full_name', { length: 255 }),
    firstName: varchar('first_name', { length: 255 }),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    sourceAt: timestamp('source_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.channelId, table.contactKey] }),
    userIdIdx: index('whatsapp_contacts_user_id_idx')
      .on(table.channelId, table.userId)
      .where(sql`${table.userId} IS NOT NULL`),
  }),
);

export type WhatsAppContact = typeof whatsappContacts.$inferSelect;
export type NewWhatsAppContact = typeof whatsappContacts.$inferInsert;
