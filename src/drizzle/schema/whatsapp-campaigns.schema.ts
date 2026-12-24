import {
  bigserial,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { campaigns } from './campaigns.schema';
import { socialMediaChannels } from './channels.schema';
import { contactImports, contacts } from './contacts.schema';
import { whatsappMessageTemplates } from './whatsapp-templates.schema';
import { workspace } from './workspace.schema';
// Type-only: erased at build, so no runtime cycle.
import type { MessageRules } from '../../whatsapp-campaigns/types/message-rules';

// WhatsApp campaigns (migration 0120). The campaign's name, status and type
// live in `campaigns`; the partial unique indexes and CHECKs are in the SQL.

const at = (name: string) => timestamp(name, { withTimezone: true });

export type WaSendMode = 'now' | 'later' | 'repeat';

export interface QuietHours {
  enabled: boolean;
  /** HH:mm in the workspace's zone; may cross midnight. */
  from: string;
  to: string;
}

export const whatsappCampaigns = pgTable('whatsapp_campaigns', {
  campaignId: uuid('campaign_id')
    .primaryKey()
    .references(() => campaigns.id, { onDelete: 'cascade' }),
  channelId: integer('channel_id').references(() => socialMediaChannels.id, {
    onDelete: 'set null',
  }),
  wabaId: varchar('waba_id', { length: 64 }).notNull(),
  sendMode: text('send_mode').$type<WaSendMode>(),
  startAt: at('start_at'),
  quietHours: jsonb('quiet_hours')
    .$type<QuietHours>()
    .notNull()
    .default({ enabled: true, from: '21:00', to: '09:00' }),
  skipRecentDays: integer('skip_recent_days').default(2),
  createdAt: at('created_at').notNull().defaultNow(),
  updatedAt: at('updated_at').notNull().defaultNow(),
});

export const whatsappCampaignMessages = pgTable(
  'whatsapp_campaign_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => whatsappCampaigns.campaignId, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    templateId: uuid('template_id').references(
      () => whatsappMessageTemplates.id,
      { onDelete: 'set null' },
    ),
    rules: jsonb('rules')
      .$type<MessageRules>()
      .notNull()
      .default({ blanks: [] }),
    createdAt: at('created_at').notNull().defaultNow(),
    updatedAt: at('updated_at').notNull().defaultNow(),
  },
  (t) => ({ positionUq: unique().on(t.campaignId, t.position) }),
);

export type AudienceKind = 'tag' | 'contact' | 'file' | 'campaign';
export type AudienceMode = 'include' | 'exclude';
/** People of an earlier campaign, by what they did with its message. */
export type EarlierGroup = 'read_no_reply' | 'replied' | 'no_read' | 'everyone';

export const whatsappCampaignSources = pgTable('whatsapp_campaign_sources', {
  id: uuid('id').primaryKey().defaultRandom(),
  campaignId: uuid('campaign_id')
    .notNull()
    .references(() => whatsappCampaigns.campaignId, { onDelete: 'cascade' }),
  mode: text('mode').$type<AudienceMode>().notNull(),
  kind: text('kind').$type<AudienceKind>().notNull(),
  tag: varchar('tag', { length: 40 }),
  contactId: uuid('contact_id').references(() => contacts.id, {
    onDelete: 'cascade',
  }),
  importId: uuid('import_id').references(() => contactImports.id, {
    onDelete: 'cascade',
  }),
  sourceCampaignId: uuid('source_campaign_id').references(() => campaigns.id, {
    onDelete: 'cascade',
  }),
  sourceGroup: text('source_group').$type<EarlierGroup>(),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const whatsappCampaignRuns = pgTable(
  'whatsapp_campaign_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => whatsappCampaigns.campaignId, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    plannedAt: at('planned_at').notNull(),
    startedAt: at('started_at'),
    finishedAt: at('finished_at'),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => ({ numberUq: unique().on(t.campaignId, t.number) }),
);

/**
 * One message to one person. `checking` = the request left and no answer came:
 * Meta's receipt decides. A late receipt never moves a state backwards.
 */
export type RecipientState =
  | 'waiting'
  | 'claimed'
  | 'checking'
  | 'held'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed'
  | 'skipped';

export const whatsappCampaignRecipients = pgTable(
  'whatsapp_campaign_recipients',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => whatsappCampaigns.campaignId, { onDelete: 'cascade' }),
    runId: uuid('run_id')
      .notNull()
      .references(() => whatsappCampaignRuns.id, { onDelete: 'cascade' }),
    messageId: uuid('message_id')
      .notNull()
      .references(() => whatsappCampaignMessages.id, { onDelete: 'cascade' }),
    contactId: uuid('contact_id').references(() => contacts.id, {
      onDelete: 'set null',
    }),
    phoneE164: varchar('phone_e164', { length: 32 }).notNull(),
    name: varchar('name', { length: 255 }),
    state: text('state').$type<RecipientState>().notNull().default('waiting'),
    reason: varchar('reason', { length: 64 }),
    plannedOn: date('planned_on', { mode: 'string' }),
    attempts: integer('attempts').notNull().default(0),
    metaMessageId: varchar('meta_message_id', { length: 255 }),
    claimedAt: at('claimed_at'),
    sentAt: at('sent_at'),
    deliveredAt: at('delivered_at'),
    readAt: at('read_at'),
    repliedAt: at('replied_at'),
    failedAt: at('failed_at'),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => ({
    personUq: unique().on(t.runId, t.messageId, t.phoneE164),
    stateIdx: index('whatsapp_campaign_recipients_state_idx').on(
      t.campaignId,
      t.state,
      t.plannedOn,
    ),
    phoneIdx: index('whatsapp_campaign_recipients_phone_idx').on(
      t.workspaceId,
      t.phoneE164,
      t.sentAt,
    ),
    messageIdx: index('whatsapp_campaign_recipients_message_idx').on(
      t.messageId,
    ),
  }),
);

/** Every business-started message, for Meta's moving 24 hours. */
export const whatsappSendLedger = pgTable(
  'whatsapp_send_ledger',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    limitKey: varchar('limit_key', { length: 80 }).notNull(),
    phoneE164: varchar('phone_e164', { length: 32 }).notNull(),
    sentAt: at('sent_at').notNull().defaultNow(),
  },
  (t) => ({
    keyIdx: index('whatsapp_send_ledger_key_idx').on(
      t.limitKey,
      t.sentAt,
      t.phoneE164,
    ),
  }),
);

/** People who said stop to a WhatsApp account. Never overridden. */
export const whatsappMarketingStops = pgTable(
  'whatsapp_marketing_stops',
  {
    wabaId: varchar('waba_id', { length: 64 }).notNull(),
    phoneE164: varchar('phone_e164', { length: 32 }).notNull(),
    how: text('how').$type<'meta' | 'typed' | 'manual'>().notNull(),
    stoppedAt: at('stopped_at').notNull().defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.wabaId, t.phoneE164] }) }),
);

/** Which contacts a file brought in or matched. */
export const contactImportMembers = pgTable(
  'contact_import_members',
  {
    importId: uuid('import_id')
      .notNull()
      .references(() => contactImports.id, { onDelete: 'cascade' }),
    contactId: uuid('contact_id')
      .notNull()
      .references(() => contacts.id, { onDelete: 'cascade' }),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.importId, t.contactId] }),
    contactIdx: index('contact_import_members_contact_idx').on(t.contactId),
  }),
);

export type WhatsAppCampaign = typeof whatsappCampaigns.$inferSelect;
export type WhatsAppCampaignMessage =
  typeof whatsappCampaignMessages.$inferSelect;
export type WhatsAppCampaignSource =
  typeof whatsappCampaignSources.$inferSelect;
export type WhatsAppCampaignRecipient =
  typeof whatsappCampaignRecipients.$inferSelect;
