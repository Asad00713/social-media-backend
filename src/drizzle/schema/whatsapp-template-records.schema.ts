import {
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { workspace } from './workspace.schema';
import { users } from './users.schema';
import { whatsappMessageTemplates } from './whatsapp-templates.schema';

/**
 * The four tables that sit around whatsapp_message_templates (migration 0109,
 * spec 3.4): History, the 30-day name lock, per-WABA state, saved places.
 */

export const WHATSAPP_TEMPLATE_EVENT_TYPE = [
  'draft_created',
  'submitted',
  'edited',
  'status_changed',
  'quality_changed',
  'category_changed',
  'components_changed',
  'test_sent',
] as const;
export type WhatsAppTemplateEventType =
  (typeof WHATSAPP_TEMPLATE_EVENT_TYPE)[number];

/** Free-form per event type; the known keys are listed for readers. */
export interface WhatsAppTemplateEventData {
  reason?: string;
  pauseReason?: string;
  previousCategory?: string;
  newCategory?: string;
  previousQuality?: string;
  newQuality?: string;
  /** Edits that count toward Meta's edit quota. */
  countsTowardQuota?: boolean;
  [key: string]: unknown;
}

export const whatsappTemplateEvents = pgTable(
  'whatsapp_template_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    templateId: uuid('template_id')
      .notNull()
      .references(() => whatsappMessageTemplates.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    type: varchar('type', { length: 32 })
      .$type<WhatsAppTemplateEventType>()
      .notNull(),
    fromStatus: varchar('from_status', { length: 32 }),
    toStatus: varchar('to_status', { length: 32 }),
    data: jsonb('data')
      .$type<WhatsAppTemplateEventData>()
      .notNull()
      .default({}),
    /** Null = the change came from Meta. */
    actorUserId: uuid('actor_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('whatsapp_template_events_template_created_idx').on(
      table.templateId,
      table.createdAt.desc(),
    ),
  ],
);

export const WHATSAPP_TEMPLATE_LOCK_SOURCE = [
  'deleted_here',
  'deleted_elsewhere',
  'meta_refused',
] as const;
export type WhatsAppTemplateLockSource =
  (typeof WHATSAPP_TEMPLATE_LOCK_SOURCE)[number];

/** Meta's 30-day lock on a deleted name+language. Keyed by WABA, not
 *  workspace: the lock is Meta's. */
export const whatsappTemplateNameLocks = pgTable(
  'whatsapp_template_name_locks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    wabaId: varchar('waba_id', { length: 64 }).notNull(),
    name: varchar('name', { length: 512 }).notNull(),
    language: varchar('language', { length: 32 }).notNull(),
    lockedUntil: timestamp('locked_until', { withTimezone: true }).notNull(),
    source: varchar('source', { length: 24 })
      .$type<WhatsAppTemplateLockSource>()
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex('whatsapp_template_name_locks_uq').on(
      table.wabaId,
      table.name,
      table.language,
    ),
  ],
);

/** Account picker, sync line and template limit, one row per workspace+WABA. */
export const whatsappWabaStates = pgTable(
  'whatsapp_waba_states',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    wabaId: varchar('waba_id', { length: 64 }).notNull(),
    /** `GET /{WABA}?fields=name`. */
    name: varchar('name', { length: 255 }),
    templateCount: integer('template_count'),
    templateLimit: integer('template_limit'),
    /** Last SUCCESSFUL sync. */
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    /** `{ message, at }`; cleared on success. */
    lastSyncError: jsonb('last_sync_error').$type<{
      message: string;
      at: string;
    } | null>(),
    /** `debug_token.data.app_id` of the token used (Resumable Upload). */
    tokenAppId: varchar('token_app_id', { length: 64 }),
    /** BE-4 (spec 5.13). */
    insights: jsonb('insights').$type<unknown>(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.wabaId] })],
);

/** A saved place for the location header. */
export const whatsappSavedPlaces = pgTable(
  'whatsapp_saved_places',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 1024 }).notNull(),
    address: varchar('address', { length: 1024 }).notNull(),
    latitude: numeric('latitude', {
      precision: 9,
      scale: 6,
      mode: 'number',
    }).notNull(),
    longitude: numeric('longitude', {
      precision: 9,
      scale: 6,
      mode: 'number',
    }).notNull(),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index('whatsapp_saved_places_workspace_idx').on(table.workspaceId),
  ],
);

export type WhatsAppTemplateEvent = typeof whatsappTemplateEvents.$inferSelect;
export type NewWhatsAppTemplateEvent =
  typeof whatsappTemplateEvents.$inferInsert;
export type WhatsAppTemplateNameLock =
  typeof whatsappTemplateNameLocks.$inferSelect;
export type WhatsAppWabaState = typeof whatsappWabaStates.$inferSelect;
export type WhatsAppSavedPlace = typeof whatsappSavedPlaces.$inferSelect;
