import {
  bigint,
  index,
  integer,
  jsonb,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import { workspace } from './workspace.schema';
import { socialMediaChannels } from './channels.schema';
import { users } from './users.schema';
// Type-only: erased at build, so no runtime cycle with the contract types.
import type {
  MetaQualityScore,
  ParameterFormat,
  TemplateOrigin,
  TemplateSpec,
  TemplateType,
} from '../../whatsapp-templates/types/template-spec.types';

/** Meta's full status set. Stored verbatim — the UI groups these into tones.
 *  Meta may add values, so consumers must tolerate an unrecognized string. */
export const WHATSAPP_TEMPLATE_STATUS = [
  'APPROVED',
  'PENDING',
  'REJECTED',
  'PAUSED',
  'DISABLED',
  'FLAGGED',
  'ARCHIVED',
  'UNARCHIVED',
  'DELETED',
  'IN_APPEAL',
  'LIMIT_EXCEEDED',
  'LOCKED',
  'REINSTATED',
  'PENDING_DELETION',
] as const;
export type WhatsAppTemplateStatus = (typeof WHATSAPP_TEMPLATE_STATUS)[number];

/** Statuses that exist only in Schedura (spec 3.2). Never sent by Meta:
 *  DRAFT = not yet sent to Meta; SUBMITTING = create called, no answer yet. */
export const WHATSAPP_TEMPLATE_LOCAL_STATUS = ['DRAFT', 'SUBMITTING'] as const;

/** What the `status` column can hold: Meta's 14 plus the two local ones. */
export type WhatsAppTemplateRowStatus =
  | WhatsAppTemplateStatus
  | (typeof WHATSAPP_TEMPLATE_LOCAL_STATUS)[number];

export const WHATSAPP_TEMPLATE_CATEGORY = [
  'MARKETING',
  'UTILITY',
  'AUTHENTICATION',
] as const;
export type WhatsAppTemplateCategory =
  (typeof WHATSAPP_TEMPLATE_CATEGORY)[number];

export const WHATSAPP_TEMPLATE_REJECTION_REASON = [
  'ABUSIVE_CONTENT',
  'CATEGORY_NOT_AVAILABLE',
  'INCORRECT_CATEGORY',
  'INVALID_FORMAT',
  'NONE',
  'PROMOTIONAL',
  'SCAM',
  'TAG_CONTENT_MISMATCH',
] as const;

/** One HEADER/BODY/FOOTER/BUTTONS block as Meta returns it. Kept loose on
 *  purpose: Phase 1 only renders these, and Meta's component shape varies by
 *  format far more than Phase 1 needs to model. */
export interface WhatsAppTemplateComponent {
  type: 'HEADER' | 'BODY' | 'FOOTER' | 'BUTTONS';
  format?: 'TEXT' | 'IMAGE' | 'VIDEO' | 'DOCUMENT' | 'LOCATION';
  text?: string;
  buttons?: Array<Record<string, any>>;
  example?: Record<string, any>;
}

export const whatsappMessageTemplates = pgTable(
  'whatsapp_message_templates',
  {
    id: uuid('id').primaryKey().defaultRandom(),

    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),

    /** The channel whose token synced this row. `social_media_channels.id` is
     *  a bigserial, so this is a bigint — NOT a uuid like the other FKs. */
    channelId: bigint('channel_id', { mode: 'number' })
      .notNull()
      .references(() => socialMediaChannels.id, { onDelete: 'cascade' }),

    /** Denormalized from channel.metadata.wabaId so webhook lookups, which
     *  arrive keyed by WABA, do not have to join through channels. */
    wabaId: varchar('waba_id', { length: 64 }).notNull(),

    /** Meta's own id. The upsert key. Null for DRAFT / SUBMITTING rows. */
    metaTemplateId: varchar('meta_template_id', { length: 64 }),

    name: varchar('name', { length: 512 }).notNull(),
    language: varchar('language', { length: 32 }).notNull(),

    /** Meta's RETURNED category, never the requested one — Meta silently
     *  overrides UTILITY to MARKETING, and category drives pricing. */
    category: varchar('category', { length: 32 })
      .$type<WhatsAppTemplateCategory>()
      .notNull(),

    status: varchar('status', { length: 32 })
      .$type<WhatsAppTemplateRowStatus>()
      .notNull(),

    rejectionReason: varchar('rejection_reason', { length: 64 }),

    components: jsonb('components')
      .$type<WhatsAppTemplateComponent[]>()
      .notNull()
      .default([]),

    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),

    // ---- Lifecycle columns (migration 0109, spec 3.3) ----

    /** What the user typed ("Weekend box"); `name` is the slug. */
    title: varchar('title', { length: 512 }),
    /** DEFAULT, CATALOG, FLOW, CALL_PERMISSION, CAROUSEL, OTP, OTHER. */
    templateType: varchar('template_type', {
      length: 32,
    }).$type<TemplateType | null>(),
    /** Meta's sub_category, verbatim. */
    subCategory: varchar('sub_category', { length: 64 }),
    /** POSITIONAL | NAMED. */
    parameterFormat: varchar('parameter_format', {
      length: 16,
    }).$type<ParameterFormat | null>(),
    /** Our editable TemplateSpec (spec 4); null for rows we cannot parse. */
    spec: jsonb('spec').$type<TemplateSpec | null>(),
    /** The category the user submitted; != category when Meta overrode it. */
    requestedCategory: varchar('requested_category', { length: 32 }),
    previousCategory: varchar('previous_category', { length: 32 }),
    categoryChangedAt: timestamp('category_changed_at', { withTimezone: true }),
    pendingCategory: varchar('pending_category', { length: 32 }),
    pendingCategoryAt: timestamp('pending_category_at', {
      withTimezone: true,
    }),
    /** GREEN | YELLOW | RED | UNKNOWN. */
    qualityScore: varchar('quality_score', {
      length: 16,
    }).$type<MetaQualityScore | null>(),
    qualityUpdatedAt: timestamp('quality_updated_at', { withTimezone: true }),
    rejectionInfo: jsonb('rejection_info').$type<{
      reason: string;
      recommendation: string | null;
    } | null>(),
    pausedUntil: timestamp('paused_until', { withTimezone: true }),
    /** FIRST_PAUSE | SECOND_PAUSE | RATE_LIMITING_PAUSE. */
    pauseReason: varchar('pause_reason', { length: 32 }),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    /** message_send_ttl_seconds. */
    ttlSeconds: integer('ttl_seconds'),
    /** Set when created from Meta's template library. */
    libraryTemplateName: varchar('library_template_name', { length: 512 }),
    /** Lane G: `{ kind: 'inbox_reply', threadKey, inboxItemId, contactName }`. */
    origin: jsonb('origin').$type<TemplateOrigin | null>(),

    createdByUserId: uuid('created_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    submittedByUserId: uuid('submitted_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    lastEditedByUserId: uuid('last_edited_by_user_id').references(
      () => users.id,
      { onDelete: 'set null' },
    ),
    lastSentByUserId: uuid('last_sent_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),

    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    firstApprovedAt: timestamp('first_approved_at', { withTimezone: true }),
    /** Last local save or last edit submitted; drives the "Last edited" sort. */
    lastEditedAt: timestamp('last_edited_at', { withTimezone: true }),
    lastSentAt: timestamp('last_sent_at', { withTimezone: true }),
    metaUpdatedAt: timestamp('meta_updated_at', { withTimezone: true }),

    /** `{ code, message, metaCode, metaSubcode, at }` from the last failed
     *  submit or edit. */
    lastSubmitError: jsonb('last_submit_error').$type<{
      code: string;
      message: string;
      metaCode: number | null;
      metaSubcode: number | null;
      at: string;
    } | null>(),

    /** Optimistic concurrency for draft autosave. */
    draftVersion: integer('draft_version').notNull().default(0),

    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    // Meta's identity for a template is (name, language) within a WABA, and a
    // WABA's templates belong to the workspace, not to one number. Drafts are
    // exempt so a half-typed name never blocks autosave; SUBMITTING is not, so
    // the same name+language cannot be submitted twice. (0109; replaces
    // whatsapp_templates_channel_name_lang_uq.)
    uniqueIndex('whatsapp_templates_ws_waba_name_lang_uq')
      .on(table.workspaceId, table.wabaId, table.name, table.language)
      .where(sql`${table.status} <> 'DRAFT'`),
    index('whatsapp_templates_ws_waba_name_idx').on(
      table.workspaceId,
      table.wabaId,
      table.name,
    ),
    index('whatsapp_templates_meta_id_idx').on(table.metaTemplateId),
    index('whatsapp_templates_waba_id_idx').on(table.wabaId),
    index('whatsapp_templates_workspace_id_idx').on(table.workspaceId),
    index('whatsapp_templates_channel_id_idx').on(table.channelId),
  ],
);

export const whatsappMessageTemplatesRelations = relations(
  whatsappMessageTemplates,
  ({ one }) => ({
    workspace: one(workspace, {
      fields: [whatsappMessageTemplates.workspaceId],
      references: [workspace.id],
    }),
    channel: one(socialMediaChannels, {
      fields: [whatsappMessageTemplates.channelId],
      references: [socialMediaChannels.id],
    }),
  }),
);

export type WhatsAppMessageTemplate =
  typeof whatsappMessageTemplates.$inferSelect;
export type NewWhatsAppMessageTemplate =
  typeof whatsappMessageTemplates.$inferInsert;
