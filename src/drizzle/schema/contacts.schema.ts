import {
  boolean,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { socialMediaChannels } from './channels.schema';
import { users } from './users.schema';
import { workspace } from './workspace.schema';

/** Where a contact came from. 'google' is deliberately absent (parked). */
export type ContactSource =
  | 'manual'
  | 'csv'
  | 'vcard'
  | 'google_csv'
  | 'inbox'
  | 'business_app'
  | 'new_message';

export type ContactImportFormat = 'csv' | 'vcard';
export type ContactImportStatus = 'open' | 'finished';

/**
 * One file imported into a workspace's contacts (migration 0116), with its
 * running counts and the opt-in attestation the importer gave. A channel is
 * only ever set together with `optInAttestedAt`; a deleted channel clears the
 * id and the attestation stays on record.
 */
export const contactImports = pgTable('contact_imports', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspace.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
  fileName: varchar('file_name', { length: 255 }).notNull(),
  format: text('format').$type<ContactImportFormat>().notNull(),
  isGoogle: boolean('is_google').notNull().default(false),
  optInChannelId: integer('opt_in_channel_id').references(
    () => socialMediaChannels.id,
    { onDelete: 'set null' },
  ),
  optInAttestedAt: timestamp('opt_in_attested_at', { withTimezone: true }),
  total: integer('total').notNull().default(0),
  created: integer('created').notNull().default(0),
  updated: integer('updated').notNull().default(0),
  unchanged: integer('unchanged').notNull().default(0),
  invalid: integer('invalid').notNull().default(0),
  status: text('status').$type<ContactImportStatus>().notNull().default('open'),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});

/**
 * A workspace's own address book (migration 0116). One row per person,
 * identified by an E.164 phone (unique per workspace) and/or an email (unique
 * per workspace, case-insensitively). At least one of the two is required.
 */
export const contacts = pgTable(
  'contacts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 255 }),
    phoneE164: varchar('phone_e164', { length: 32 }),
    email: varchar('email', { length: 320 }),
    tags: text('tags')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    source: text('source').$type<ContactSource>().notNull(),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    wsPhoneUq: uniqueIndex('contacts_ws_phone_uq')
      .on(t.workspaceId, t.phoneE164)
      .where(sql`${t.phoneE164} IS NOT NULL`),
    wsEmailUq: uniqueIndex('contacts_ws_email_uq')
      .on(t.workspaceId, sql`lower(${t.email})`)
      .where(sql`${t.email} IS NOT NULL`),
    wsNameIdx: index('contacts_ws_name_idx').on(
      t.workspaceId,
      sql`lower(${t.name})`,
      t.id,
    ),
    tagsGin: index('contacts_tags_gin').using('gin', t.tags),
  }),
);

/**
 * The E.164 numbers a workspace removed from its contacts on purpose
 * (migration 0117): a delete, or an edit that changed or cleared the phone.
 * The known-people mirror never inserts a suppressed number. A manual add, an
 * edit to the number, or an import row with it lifts the suppression.
 */
export const contactSuppressions = pgTable(
  'contact_suppressions',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    phoneE164: varchar('phone_e164', { length: 16 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.workspaceId, t.phoneE164] }),
  }),
);

export type Contact = typeof contacts.$inferSelect;
export type NewContact = typeof contacts.$inferInsert;
export type ContactImport = typeof contactImports.$inferSelect;
export type NewContactImport = typeof contactImports.$inferInsert;
export type ContactSuppression = typeof contactSuppressions.$inferSelect;
