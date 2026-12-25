import {
  bigserial,
  boolean,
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
import { users } from './users.schema';
import { whatsappMessageTemplates } from './whatsapp-templates.schema';
import { workspace } from './workspace.schema';
// Type-only: erased at build, so no runtime cycle.
import type { MessageRules } from '../../whatsapp-campaigns/types/message-rules';

// WhatsApp campaigns (migrations 0120, 0121 and 0123). The campaign's name, status and type
// live in `campaigns`; the partial unique indexes and CHECKs are in the SQL.

const at = (name: string) => timestamp(name, { withTimezone: true });

const userRef = (name: string) =>
  uuid(name).references(() => users.id, { onDelete: 'set null' });

export type WaSendMode = 'now' | 'later' | 'repeat';

export interface QuietHours {
  enabled: boolean;
  /** HH:mm in the workspace's zone; may cross midnight. */
  from: string;
  to: string;
}

/** When a campaign repeats, on the clock of the workspace's zone. */
export type Repeat = {
  /** HH:mm */
  time: string;
  /** The last day it can go (yyyy-MM-dd). */
  until: string;
} & (
  | { every: 'week' | 'two_weeks'; /** 0 = Sunday. */ weekday: number }
  /** 29 to 31 fall on the last day of a shorter month. */
  | { every: 'month'; monthDay: number }
);

/** Who gets a follow-up. Nobody who wrote back or asked to stop. */
export type FollowUpGroup = 'no_reply' | 'read_no_reply';

/** Why a time of a repeating campaign didn't go. */
export type SkipReason = 'user' | 'missed' | 'nobody';

/** Why a campaign is paused. All but `user` and `early_stop` come from Meta or a check. */
export type PauseReason =
  | 'user'
  | 'early_stop'
  | 'not_ready'
  | 'more_people'
  | 'offer_ended'
  | 'template_paused'
  | 'template_disabled'
  | 'template_missing'
  | 'payment'
  | 'account_restricted'
  | 'limited'
  | 'number'
  | 'media'
  | 'refused';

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
  repeat: jsonb('repeat').$type<Repeat>(),
  /** The first time's day: "every 2 weeks" counts from it. */
  repeatFrom: date('repeat_from', { mode: 'string' }),
  quietHours: jsonb('quiet_hours')
    .$type<QuietHours>()
    .notNull()
    .default({ enabled: true, from: '21:00', to: '09:00' }),
  skipRecentDays: integer('skip_recent_days').default(2),
  launchedByUserId: userRef('launched_by_user_id'),
  /** People confirmed at launch; other campaigns plan around them. */
  plannedPeople: integer('planned_people').notNull().default(0),
  /** "Start now anyway": quiet hours don't count until then. */
  quietOffUntil: at('quiet_off_until'),
  goFirstAt: at('go_first_at'),
  /** When the offer ends, whoever is left is left out instead of a pause. */
  leaveOutLate: boolean('leave_out_late').notNull().default(false),
  /** The list was made, just before the first message. */
  lockedAt: at('locked_at'),
  stoppedAt: at('stopped_at'),
  /** "Try again" opened a finished one: turns before this are over. */
  reopenedAt: at('reopened_at'),
  pausedAt: at('paused_at'),
  pauseReason: varchar('pause_reason', { length: 32 }).$type<PauseReason>(),
  pauseUntil: at('pause_until'),
  /** Meta's error code behind the pause. */
  pauseCode: integer('pause_code'),
  /** The message it is about; null = the first one, or all of them. */
  pauseMessageId: uuid('pause_message_id'),
  allowedAgainAt: at('allowed_again_at'),
  approval: text('approval').$type<'asked' | 'approved' | 'sent_back'>(),
  askedByUserId: userRef('asked_by_user_id'),
  askedAt: at('asked_at'),
  askNote: varchar('ask_note', { length: 500 }),
  /** Null = any Owner or Admin. */
  approverUserId: userRef('approver_user_id'),
  remindedAt: at('reminded_at'),
  decidedByUserId: userRef('decided_by_user_id'),
  decidedAt: at('decided_at'),
  decisionNote: varchar('decision_note', { length: 500 }),
  clicks: integer('clicks'),
  clicksAt: at('clicks_at'),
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
    /** Days after the message before it; null on the first. */
    gapDays: integer('gap_days'),
    goesTo: text('goes_to').$type<FollowUpGroup>(),
    clicks: integer('clicks'),
    /** What people got before the message was changed for the rest. */
    earlier: jsonb('earlier')
      .$type<{ rules: MessageRules; until: string }[]>()
      .notNull()
      .default([]),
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
    /** What this time says; null on a coming one = the same as the last. */
    rules: jsonb('rules').$type<MessageRules>(),
    skippedAt: at('skipped_at'),
    skipReason: text('skip_reason').$type<SkipReason>(),
    remindedAt: at('reminded_at'),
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
    /** Meta's id for the person; it can differ from the phone. */
    waId: varchar('wa_id', { length: 32 }),
    sendOrder: integer('send_order').notNull().default(0),
    nextTryAt: at('next_try_at'),
    errorCode: integer('error_code'),
    stoppedAt: at('stopped_at'),
    /** The Inbox chat the message is in; null until it is written there. */
    threadKey: text('thread_key'),
    /** The template this person got: it can change for the rest. */
    templateId: uuid('template_id').references(
      () => whatsappMessageTemplates.id,
      { onDelete: 'set null' },
    ),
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
    /** The reply that said stop. */
    messageId: varchar('message_id', { length: 255 }),
  },
  (t) => ({ pk: primaryKey({ columns: [t.wabaId, t.phoneE164] }) }),
);

/** One WhatsApp account: its limit, and what it shares that limit with. */
export const whatsappAccounts = pgTable('whatsapp_accounts', {
  wabaId: varchar('waba_id', { length: 64 }).primaryKey(),
  /** The business portfolio; null while Meta hasn't told. */
  limitKey: varchar('limit_key', { length: 80 }),
  /** Null with `isUnlimited` false = Meta hasn't told. */
  perDay: integer('per_day'),
  isUnlimited: boolean('is_unlimited').notNull().default(false),
  /** Meta's receipts reach us: silence about one message then means something. */
  lastReceiptAt: at('last_receipt_at'),
  updatedAt: at('updated_at').notNull().defaultNow(),
});

/** What happened to a campaign, for its report. */
export const whatsappCampaignEvents = pgTable('whatsapp_campaign_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  campaignId: uuid('campaign_id')
    .notNull()
    .references(() => whatsappCampaigns.campaignId, { onDelete: 'cascade' }),
  type: varchar('type', { length: 32 }).notNull(),
  data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
  /** Null = Meta or Schedura did it. */
  actorUserId: userRef('actor_user_id'),
  createdAt: at('created_at').notNull().defaultNow(),
});

/** A reply that may mean "stop": a person decides. */
export const whatsappStopQuestions = pgTable('whatsapp_stop_questions', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspace.id, { onDelete: 'cascade' }),
  channelId: integer('channel_id')
    .notNull()
    .references(() => socialMediaChannels.id, { onDelete: 'cascade' }),
  campaignId: uuid('campaign_id')
    .notNull()
    .references(() => whatsappCampaigns.campaignId, { onDelete: 'cascade' }),
  phoneE164: varchar('phone_e164', { length: 32 }).notNull(),
  messageId: varchar('message_id', { length: 255 }).notNull(),
  askedAt: at('asked_at').notNull().defaultNow(),
  answer: text('answer').$type<'stop' | 'keep'>(),
  answeredByUserId: userRef('answered_by_user_id'),
  answeredAt: at('answered_at'),
});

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
export type WhatsAppCampaignRun = typeof whatsappCampaignRuns.$inferSelect;
export type WhatsAppCampaignSource =
  typeof whatsappCampaignSources.$inferSelect;
export type WhatsAppCampaignRecipient =
  typeof whatsappCampaignRecipients.$inferSelect;
