import {
  pgTable,
  uuid,
  text,
  timestamp,
  varchar,
  boolean,
  jsonb,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';
import { users } from './users.schema';
import { workspace } from './workspace.schema';

// =============================================================================
// Campaign Type / Status
// =============================================================================
export const CAMPAIGN_TYPES = [
  'bulk',
  'drip',
  'evergreen',
  'whatsapp',
] as const;
export type CampaignTypeDb = (typeof CAMPAIGN_TYPES)[number];

export const CAMPAIGN_STATUSES = [
  'draft',
  'scheduled',
  'active',
  'paused',
  'completed',
  'failed',
] as const;
export type CampaignStatusDb = (typeof CAMPAIGN_STATUSES)[number];

export const CAMPAIGN_SLOT_STATUSES = [
  'pending', // not yet launched (or paused back)
  'scheduled', // materialized + enqueued, awaiting publish
  'publishing',
  'published',
  'failed',
  'skipped', // past-due at launch, or an unapproved AI slot
] as const;
export type CampaignSlotStatus = (typeof CAMPAIGN_SLOT_STATUSES)[number];

// =============================================================================
// Campaign Schedule JSON — mirrors the frontend `CampaignSchedule` union
// (bulk / drip / evergreen). Field names reproduced verbatim so the API
// round-trips without translation.
// =============================================================================
export interface CampaignScheduleBulkJson {
  type: 'bulk';
  startDate: string;
  endDate: string;
  defaultTime: string;
  timezone: string;
  perDayTimes?: Record<string, string>;
  blackoutDates: string[];
  skipWeekends: boolean;
}

export interface CampaignScheduleDripJson {
  type: 'drip';
  startDate: string;
  endDate: string | null;
  weekdays: number[];
  times: string[];
  timezone: string;
  blackoutDates: string[];
  maxPostCount?: number;
}

export interface CampaignScheduleEvergreenJson {
  type: 'evergreen';
  startDate: string;
  weekdays: number[];
  times: string[];
  timezone: string;
  blackoutDates: string[];
  loop: boolean;
}

/**
 * A WhatsApp campaign has no posting days: when it goes is in
 * `whatsapp_campaigns`. Only the zone its times are read in is kept here.
 */
export interface CampaignScheduleWhatsAppJson {
  type: 'whatsapp';
  timezone: string;
}

/** The schedules made of posting days. */
export type PostsScheduleJson =
  | CampaignScheduleBulkJson
  | CampaignScheduleDripJson
  | CampaignScheduleEvergreenJson;

export type CampaignScheduleJson =
  | PostsScheduleJson
  | CampaignScheduleWhatsAppJson;

export function isPostsSchedule(
  schedule: CampaignScheduleJson,
): schedule is PostsScheduleJson {
  return schedule.type !== 'whatsapp';
}

// =============================================================================
// Channel Day Content JSON — mirrors the frontend `ChannelDayContent` shape.
// =============================================================================
export interface ChannelDayContentMediaJson {
  id: string;
  filename: string;
  kind: 'image' | 'video';
  url?: string;
  /**
   * Everything the composer keeps on a file (its `DraftMediaItem`), so a
   * campaign post publishes with the same alt text, tags and crop as any
   * other. Absent on slots written by the older campaign composer.
   */
  type?: 'image' | 'video' | 'gif' | 'document';
  width?: number;
  height?: number;
  durationSec?: number;
  sizeBytes?: number;
  altText?: string;
  tags?: Array<{ username: string; name?: string; x: number; y: number }>;
  focalPoint?: { x: number; y: number };
  libraryItemId?: string;
  /** What the editor made this file from. Never sent to a publisher. */
  editedFrom?: Record<string, unknown>;
  /** A platform's own copy of the file, keyed by platform. */
  channelVariants?: Record<
    string,
    { url: string; width?: number; height?: number }
  >;
}

export interface ChannelDayContentPollJson {
  question: string;
  options: string[];
  durationDays: number;
}

export interface ChannelDayContentJson {
  mode: 'manual' | 'library' | 'ai';
  postType: string;
  caption: string;
  media: ChannelDayContentMediaJson[];
  threadParts: string[];
  poll?: ChannelDayContentPollJson;
  templateIds: string[];
  /**
   * Values for the `{{placeholders}}` in the template this slot was made from,
   * keyed by placeholder name — `{ drink: 'Cold brew', price: 'Rs. 450' }`.
   *
   * Kept beside `templateIds` rather than baked into `caption`, because the
   * fill-in table edits the blanks and not the sentence around them: the
   * template can be reworded afterwards and each day's answers still apply.
   *
   * Absent on every slot written before blanks existed, and on any slot not
   * made from a template — always read defensively.
   */
  templateValues?: Record<string, string>;
  aiSubState?:
    | 'idle'
    | 'generating'
    | 'pending_review'
    | 'approved'
    | 'skipped';
  platformSpecific?: Record<string, unknown>;
  /** Which `{a|b}` wording this channel publishes, 0-based. Absent = the first. */
  variationPick?: number;
  /**
   * Sub-destination for chat/messaging platforms (Slack/Discord): which
   * Slack channel / Discord text channel this slot's message goes to.
   * Absent for every social platform. Mirrors PostTarget['destination']
   * (src/drizzle/schema/posts.schema.ts) — carried into the materialized
   * post's target at launch/resume time.
   */
  destination?: {
    id: string;
    name?: string;
  };
}

/**
 * Which channels repeat one post across the campaign's days.
 * - `channels`: each channel in `channelIds` has the same post on every day.
 * - `all`: every channel shares one caption and media; each keeps its own
 *   format and settings. `channelIds` is empty.
 */
export interface CampaignSyncJson {
  mode: 'off' | 'channels' | 'all';
  channelIds: string[];
}

// =============================================================================
// 1. Campaigns — main table for campaign configurations
// =============================================================================
export const campaigns = pgTable('campaigns', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspace.id, { onDelete: 'cascade' }),
  createdById: uuid('created_by_id')
    .notNull()
    .references(() => users.id, { onDelete: 'set null' }),

  name: varchar('name', { length: 255 }).notNull(),
  description: text('description'),

  type: varchar('type', { length: 20 }).notNull(),
  status: varchar('status', { length: 20 }).default('draft').notNull(),

  schedule: jsonb('schedule').$type<CampaignScheduleJson>().notNull(),

  contentSource: varchar('content_source', { length: 20 })
    .default('manual')
    .notNull(),

  // AiAutopilotConfig; kept loose server-side
  aiConfig: jsonb('ai_config').$type<Record<string, unknown> | null>(),

  libraryTemplateIds: jsonb('library_template_ids')
    .$type<string[]>()
    .default([]),

  // Cache of target channel ids / platforms (avoids joins for list views)
  channelIds: jsonb('channel_ids').$type<string[]>().default([]).notNull(),
  platforms: jsonb('platforms').$type<string[]>().default([]).notNull(),

  sync: jsonb('sync')
    .$type<CampaignSyncJson>()
    .default({ mode: 'off', channelIds: [] })
    .notNull(),

  launchedAt: timestamp('launched_at', { withTimezone: true }),

  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// =============================================================================
// 2. Campaign Days — per-date state within a campaign (e.g. user-skipped days)
// =============================================================================
export const campaignDays = pgTable(
  'campaign_days',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => campaigns.id, { onDelete: 'cascade' }),

    date: varchar('date', { length: 10 }).notNull(), // yyyy-MM-dd
    skip: boolean('skip').default(false).notNull(),

    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => ({
    uqCampaignDate: uniqueIndex('campaign_days_campaign_date_uq').on(
      t.campaignId,
      t.date,
    ),
  }),
);

// =============================================================================
// 3. Campaign Slot Content — per-date, per-channel content payload
// =============================================================================
export const campaignSlotContent = pgTable(
  'campaign_slot_content',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => campaigns.id, { onDelete: 'cascade' }),

    date: varchar('date', { length: 10 }).notNull(), // yyyy-MM-dd
    channelId: varchar('channel_id', { length: 255 }).notNull(),
    time: varchar('time', { length: 5 }).notNull(), // HH:mm — slot's fire time

    content: jsonb('content').$type<ChannelDayContentJson>().notNull(),

    // Taken out of the campaign's sync: this day has its own post.
    syncOwn: boolean('sync_own').default(false).notNull(),

    scheduledAt: timestamp('scheduled_at', { withTimezone: true }),
    slotStatus: varchar('slot_status', { length: 20 })
      .$type<CampaignSlotStatus>()
      .notNull()
      .default('pending'),
    postId: uuid('post_id'),
    jobId: varchar('job_id', { length: 120 }),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    lastError: text('last_error'),

    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (t) => ({
    uqCampaignDateChannelTime: uniqueIndex(
      'campaign_slot_content_campaign_date_channel_time_uq',
    ).on(t.campaignId, t.date, t.channelId, t.time),
  }),
);

// =============================================================================
// Relations
// =============================================================================
export const campaignsRelations = relations(campaigns, ({ one, many }) => ({
  workspace: one(workspace, {
    fields: [campaigns.workspaceId],
    references: [workspace.id],
  }),
  createdBy: one(users, {
    fields: [campaigns.createdById],
    references: [users.id],
  }),
  days: many(campaignDays),
  slotContent: many(campaignSlotContent),
}));

export const campaignDaysRelations = relations(campaignDays, ({ one }) => ({
  campaign: one(campaigns, {
    fields: [campaignDays.campaignId],
    references: [campaigns.id],
  }),
}));

export const campaignSlotContentRelations = relations(
  campaignSlotContent,
  ({ one }) => ({
    campaign: one(campaigns, {
      fields: [campaignSlotContent.campaignId],
      references: [campaigns.id],
    }),
  }),
);

// =============================================================================
// Type Exports
// =============================================================================
export type Campaign = typeof campaigns.$inferSelect;
export type NewCampaign = typeof campaigns.$inferInsert;

export type CampaignDay = typeof campaignDays.$inferSelect;
export type NewCampaignDay = typeof campaignDays.$inferInsert;

export type CampaignSlotContent = typeof campaignSlotContent.$inferSelect;
export type NewCampaignSlotContent = typeof campaignSlotContent.$inferInsert;
