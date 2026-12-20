import {
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { socialMediaChannels } from './channels.schema';
import { contactImports } from './contacts.schema';
import { users } from './users.schema';

/**
 * Who confirmed that a contact agreed to receive WhatsApp messages from a
 * channel's business (migration 0114). One row per channel and contact; the
 * first confirmation is kept and never overwritten.
 *
 * `contact_key` is the E.164 digits without `+` (the `wa_id` shape).
 */
export const whatsappContactConsents = pgTable(
  'whatsapp_contact_consents',
  {
    channelId: integer('channel_id')
      .notNull()
      .references(() => socialMediaChannels.id, { onDelete: 'cascade' }),
    contactKey: varchar('contact_key', { length: 255 }).notNull(),
    consentedByUserId: uuid('consented_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    consentedAt: timestamp('consented_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    // 0116: 'dialog' = confirmed in New message, 'import' = recorded by a
    // contacts import (then `importId` names the file).
    source: text('source')
      .$type<'dialog' | 'import'>()
      .notNull()
      .default('dialog'),
    importId: uuid('import_id').references(() => contactImports.id, {
      onDelete: 'set null',
    }),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.channelId, table.contactKey] }),
  }),
);

export type WhatsAppContactConsent =
  typeof whatsappContactConsents.$inferSelect;
export type NewWhatsAppContactConsent =
  typeof whatsappContactConsents.$inferInsert;
