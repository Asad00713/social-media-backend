import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, desc, eq, gt, inArray, lt, ne, or, sql } from 'drizzle-orm';
import { db, type DbType } from '../drizzle/db';
import {
  campaigns,
  campaignDays,
  campaignSlotContent,
  CAMPAIGN_STATUSES,
  type Campaign,
  type CampaignDay,
  isPostsSchedule,
  type CampaignSlotContent,
  type CampaignScheduleJson,
  type PostsScheduleJson,
  type CampaignSyncJson,
  type ChannelDayContentJson,
} from '../drizzle/schema/campaigns.schema';
import { socialMediaChannels } from '../drizzle/schema/channels.schema';
import { mediaTemplates } from '../drizzle/schema/media-library.schema';
import { posts } from '../drizzle/schema/posts.schema';
import {
  addDays,
  loadWorkspaceTimezone,
  zonedClock,
} from '../planner/lib/workspace-time';
import { computeSlotSchedule } from './campaign-schedule.util';
import { checkTemplateValues } from './template-values.util';
import { cadenceOf, computeSpan, type Cadence } from './lib/campaign-span';
import {
  isChannelSynced,
  missingSlots,
  planSync,
  postingDates,
  readSync,
  siblingEdits,
  slotSyncState,
  syncedContent,
  SYNC_OFF,
  withCampaignPost,
  type NewSlot,
  type SyncChoice,
} from './lib/campaign-sync';
import { withoutPostingDay, withPostingDay } from './lib/schedule-window';
import {
  CampaignPublishingService,
  QueueLimitReachedError,
} from './campaign-publishing.service';
import { EvergreenService, type EvergreenCampaignDto } from './evergreen.service';
import {
  loadCampaignBriefs,
  type WhatsAppCampaignBriefDto,
} from '../whatsapp-campaigns/campaign-brief';
import { ApprovalPolicyService } from '../posts/composer/services/approval-policy.service';

// ==========================================================================
// Response DTO — mirrors the frontend `Campaign` shape byte-for-byte so the
// API round-trips without translation. See socialmedia-frontend
// `src/features/campaigns/types/campaign.ts`.
// ==========================================================================

export interface SlotRuntimeStatusDto {
  slotStatus: string;
  scheduledAt: string | null;
  publishedAt: string | null;
  lastError: string | null;
}

export interface CampaignDaySlotDto {
  // Keyed by `${channelId}@${time}` (not channelId alone) so a drip day with
  // two slots on the same channel at different times (09:00 & 17:00) keeps
  // BOTH entries — a channelId-only key would let the second slot overwrite
  // the first. Each entry carries its own `time` so consumers can read it back.
  channelContent: Record<
    string,
    ChannelDayContentJson & {
      runtime?: SlotRuntimeStatusDto;
      time: string;
      /** Set while the channel is synced: does this day follow the others? */
      sync?: 'shared' | 'own';
    }
  >;
  skip?: boolean;
}

export type CampaignSlotContentDto = Record<string, CampaignDaySlotDto>;

export interface CampaignMetricsDto {
  postsPlanned: number;
  postsPublished: number;
  postsFailed: number;
  postsSkipped: number;
}

/** One bar on the Planner calendar: no slot content, just where and how much. */
export interface CampaignSpanDto {
  id: string;
  name: string;
  type: 'bulk' | 'drip' | 'evergreen';
  status: 'scheduled' | 'active' | 'paused' | 'completed' | 'failed';
  /** yyyy-MM-dd in the WORKSPACE zone, from the first slot instant. */
  startDate: string;
  /** Workspace zone; null = open-ended. */
  endDate: string | null;
  /** The campaign's own zone (decides when slots fire only). */
  timezone: string;
  channelIds: string[];
  postsPlanned: number;
  postsPublished: number;
  /** Next scheduled slot instant. */
  nextPostAt: string | null;
  cadence: Cadence;
}

export interface CampaignDto {
  id: string;
  workspaceId: string;
  /** Who made it; the client names them from the workspace's members. */
  createdById: string;
  name: string;
  description: string | null;
  type: string;
  status: string;
  channelIds: string[];
  platforms: string[];
  schedule: CampaignScheduleJson;
  contentSource: string;
  aiConfig: Record<string, unknown> | null;
  libraryTemplateIds: string[];
  slotContent: CampaignSlotContentDto;
  metrics: CampaignMetricsDto;
  sync: CampaignSyncJson;
  /** Only on a WhatsApp campaign: what its row in the list says. */
  whatsapp: WhatsAppCampaignBriefDto | null;
  createdAt: string;
  updatedAt: string;
  launchedAt: string | null;
  nextRunAt: string | null;
}

/** A campaign made of posts: what every write below works on. */
type PostsCampaignDto = Omit<CampaignDto, 'schedule'> & {
  schedule: PostsScheduleJson;
};

export interface CampaignListFilters {
  status?: string;
  search?: string;
}

export type CampaignStatusCounts = Record<
  'all' | 'draft' | 'scheduled' | 'active' | 'paused' | 'completed' | 'failed',
  number
>;

// ==========================================================================
// Write DTOs — mirror the frontend mock store's input shapes
// (campaigns-mock-store.ts: CreateSimpleCampaignInput / UpdateCampaignPatch).
// ==========================================================================

export interface CreateSimpleCampaignDto {
  name: string;
  description?: string;
  startDate: string; // yyyy-MM-dd
  endDate: string; // yyyy-MM-dd
  timezone: string;
  defaultTime: string; // HH:mm
  skipWeekends: boolean;
  /** Each gets an empty post on every posting day. */
  channelIds?: string[];
}

/** Fields the builder can patch on the campaign itself (not slot content). */
export interface UpdateCampaignDto {
  name?: string;
  description?: string | null;
  channelIds?: string[];
  platforms?: string[];
  contentSource?: string;
  aiConfig?: Record<string, unknown> | null;
  scheduleDefaultTime?: string;
  skipWeekends?: boolean;
  blackoutDates?: string[];
  /** Simple campaigns: the first and last day. */
  startDate?: string;
  endDate?: string;
  /** Library templates the campaign's days are written from. Real input, not
   *  a derived cache — validated against the workspace before it is saved. */
  libraryTemplateIds?: string[];
}

export interface CreateDripCampaignDto {
  name: string;
  description?: string;
  startDate: string; // yyyy-MM-dd
  endDate: string; // yyyy-MM-dd
  timezone: string;
  weekdays: number[]; // 0=Sun … 6=Sat
  times: string[]; // HH:mm[]
  maxPostCount?: number;
  blackoutDates?: string[];
}

export interface AddEventDto {
  date: string;
  channelId: string;
  postType?: string;
  platform?: string;
  time?: string; // HH:mm — defaults to the schedule's resolved time
}

export interface UpdateEventDto {
  date: string;
  channelId: string;
  patch: Partial<ChannelDayContentJson>;
  time?: string; // HH:mm — disambiguates a multi-time slot when provided
  newTime?: string; // HH:mm — content-preserving time move (blocked if past; re-enqueues a launched scheduled slot)
}

export interface RemoveEventDto {
  date: string;
  channelId: string;
  time?: string; // HH:mm — disambiguates a multi-time slot when provided
}

export interface SetSyncDto extends SyncChoice {
  mode: CampaignSyncJson['mode'];
  channelIds?: string[];
}

export interface SetEventOwnDto {
  date: string;
  channelId: string;
  own: boolean;
}

/** Fields of a slot DTO that are not its content: a client that sends a whole
 *  slot back as its patch must not write them into the stored content. */
const NOT_CONTENT = ['time', 'runtime', 'sync'];

export const SYNC_CONFLICT_CODE = 'CAMPAIGN_SYNC_CONFLICT';

/** Loose shape of the frontend `AiAutopilotConfig` — enough to reproduce
 *  `mockAiCaption` server-side. Kept loose (matches `campaigns.aiConfig`
 *  column typing) since the full shape lives in the frontend only. */
interface AiAutopilotConfigJson {
  brief?: string;
  tone?: string[];
  approvalMode?: 'auto' | 'preview';
  guardrails?: {
    mustIncludeCta?: boolean;
  };
}

const ACTIVE_NEXT_RUN_STATUSES = new Set(['active', 'scheduled']);

// Hard stop for the day-by-day scan in computeNextRun so a malformed
// schedule (e.g. end < start) can never loop indefinitely.
const MAX_NEXT_RUN_SCAN_DAYS = 3660; // ~10 years

type BulkSchedule = Extract<CampaignScheduleJson, { type: 'bulk' }>;

@Injectable()
export class CampaignsService {
  private readonly logger = new Logger(CampaignsService.name);

  constructor(
    private readonly publishing: CampaignPublishingService,
    private readonly evergreen: EvergreenService,
    // Not @Optional: PostsModule exports it. Optional in the type only so
    // the unit specs that build the service positionally need not pass it.
    private readonly approvalPolicy?: ApprovalPolicyService,
  ) {}

  /**
   * The workspace approval policy: campaign posts carry no per-post
   * approval, so a covered person may not set any going out (launch, resume,
   * or a content edit of a launched slot). `actorId` is the caller, and is
   * required: a check that an omitted id silently skipped would fail open.
   */
  private async assertMayActivate(
    workspaceId: string,
    actorId: string,
  ): Promise<void> {
    await this.approvalPolicy?.assertMayActivate(workspaceId, actorId);
  }

  // ==========================================================================
  // Pure helpers — no DB access. Exported as instance methods so they're
  // directly unit-testable and reusable by the write half (Task 3/4).
  // ==========================================================================

  /**
   * Port of the frontend `isChannelDayFilled` (slot-content.ts). AI mode
   * always counts as filled (it generates at runtime); library mode needs at
   * least one assigned template; poll needs a non-blank question; thread
   * needs a non-blank caption (media does not count for threads); every
   * other manual post type is filled by a non-blank caption OR any media.
   */
  isSlotFilled(content: ChannelDayContentJson | undefined): boolean {
    if (!content) return false;
    if (content.mode === 'ai') return true;
    if (content.mode === 'library') return content.templateIds.length > 0;

    if (content.postType === 'poll') {
      return !!content.poll && content.poll.question.trim().length > 0;
    }
    if (content.postType === 'thread') {
      return content.caption.trim().length > 0;
    }
    if (content.caption.trim().length > 0) return true;
    if (content.media.length > 0) return true;
    return false;
  }

  /**
   * postsPlanned = count of filled slots whose date is a non-skipped day.
   * A date with no matching `campaignDays` row is treated as non-skipped
   * (skip defaults to false). published/failed/skipped are computed from
   * each slot's real `slotStatus` (written by `CampaignStatusSyncListener`
   * as posts actually publish/fail, and by `launch`/`resume` for
   * past-due/unavailable-channel skips) — always computed-on-read, never
   * stored as a separate counter, so it can't drift from the slot rows.
   */
  computeMetrics(
    days: Pick<CampaignDay, 'date' | 'skip'>[],
    slots: Pick<CampaignSlotContent, 'date' | 'content' | 'slotStatus'>[],
  ): CampaignMetricsDto {
    const skippedDates = new Set(
      days.filter((d) => d.skip).map((d) => d.date),
    );

    let postsPlanned = 0;
    let postsPublished = 0;
    let postsFailed = 0;
    let postsSkipped = 0;
    for (const slot of slots) {
      if (skippedDates.has(slot.date)) continue;
      if (!this.isSlotFilled(slot.content)) continue;
      postsPlanned += 1;
      if (slot.slotStatus === 'published') postsPublished += 1;
      else if (slot.slotStatus === 'failed') postsFailed += 1;
      else if (slot.slotStatus === 'skipped') postsSkipped += 1;
    }

    return {
      postsPlanned,
      postsPublished,
      postsFailed,
      postsSkipped,
    };
  }

  /**
   * Display-only next-firing computation. Returns null for any status other
   * than 'active'/'scheduled', or when no future firing exists within the
   * schedule's start–end window. Not a real job trigger — Phase 2's
   * scheduler supersedes this.
   */
  computeNextRun(
    schedule: CampaignScheduleJson,
    status: string,
  ): string | null {
    // TODO(phase-2): honor schedule.timezone — currently uses server-local
    // time; correct only on a UTC server. Display-only in Phase 1.
    if (!ACTIVE_NEXT_RUN_STATUSES.has(status)) return null;
    if (!isPostsSchedule(schedule)) return null;

    const now = new Date();
    const blackout = new Set(schedule.blackoutDates ?? []);

    if (schedule.type === 'bulk') {
      const time = schedule.perDayTimes ?? {};
      return this.scanDailyWindow({
        startDate: schedule.startDate,
        endDate: schedule.endDate,
        now,
        blackout,
        skipWeekends: schedule.skipWeekends,
        timeFor: (date) => time[date] ?? schedule.defaultTime,
      });
    }

    // drip / evergreen share the weekday+times model.
    const weekdays = new Set(schedule.weekdays ?? []);
    const times = [...(schedule.times ?? [])].sort();
    if (weekdays.size === 0 || times.length === 0) return null;

    const endDate = schedule.type === 'drip' ? schedule.endDate : null;

    return this.scanWeekdayWindow({
      startDate: schedule.startDate,
      endDate,
      now,
      blackout,
      weekdays,
      times,
    });
  }

  private scanDailyWindow(params: {
    startDate: string;
    endDate: string;
    now: Date;
    blackout: Set<string>;
    skipWeekends: boolean;
    timeFor: (date: string) => string;
  }): string | null {
    const { startDate, endDate, now, blackout, skipWeekends, timeFor } =
      params;

    let cursor = this.parseIsoDate(startDate);
    const end = this.parseIsoDate(endDate);
    if (!cursor || !end) return null;

    for (let i = 0; i < MAX_NEXT_RUN_SCAN_DAYS && cursor <= end; i += 1) {
      const iso = this.toIsoDate(cursor);
      const isWeekend = cursor.getDay() === 0 || cursor.getDay() === 6;

      if (!blackout.has(iso) && !(skipWeekends && isWeekend)) {
        const candidate = this.combineDateTime(iso, timeFor(iso));
        if (candidate && candidate.getTime() >= now.getTime()) {
          return candidate.toISOString();
        }
      }

      cursor = this.addDays(cursor, 1);
    }

    return null;
  }

  private scanWeekdayWindow(params: {
    startDate: string;
    endDate: string | null;
    now: Date;
    blackout: Set<string>;
    weekdays: Set<number>;
    times: string[];
  }): string | null {
    const { startDate, endDate, now, blackout, weekdays, times } = params;

    let cursor = this.parseIsoDate(startDate);
    if (!cursor) return null;
    const end = endDate ? this.parseIsoDate(endDate) : null;

    // If start is in the past, begin scanning from today so we don't waste
    // the whole loop budget walking through history for long-running drips.
    const today = this.parseIsoDate(this.toIsoDate(now));
    if (today && cursor < today) cursor = today;

    for (
      let i = 0;
      i < MAX_NEXT_RUN_SCAN_DAYS && (!end || cursor <= end);
      i += 1
    ) {
      const iso = this.toIsoDate(cursor);

      if (weekdays.has(cursor.getDay()) && !blackout.has(iso)) {
        for (const time of times) {
          const candidate = this.combineDateTime(iso, time);
          if (candidate && candidate.getTime() >= now.getTime()) {
            return candidate.toISOString();
          }
        }
      }

      cursor = this.addDays(cursor, 1);
    }

    return null;
  }

  private parseIsoDate(iso: string | null | undefined): Date | null {
    if (!iso) return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
    if (!match) return null;
    const [, y, m, d] = match;
    return new Date(Number(y), Number(m) - 1, Number(d));
  }

  private toIsoDate(d: Date): string {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
      d.getDate(),
    ).padStart(2, '0')}`;
  }

  private addDays(d: Date, days: number): Date {
    const next = new Date(d);
    next.setDate(next.getDate() + days);
    return next;
  }

  private combineDateTime(iso: string, time: string): Date | null {
    const match = /^(\d{2}):(\d{2})$/.exec(time ?? '');
    if (!match) return null;
    const [, hh, mm] = match;
    const base = this.parseIsoDate(iso);
    if (!base) return null;
    base.setHours(Number(hh), Number(mm), 0, 0);
    return base;
  }

  /**
   * Port of the frontend `emptyChannelDayContent` (slot-content.ts). Builds a
   * blank slot payload for a freshly-added channel-day.
   */
  emptyChannelDayContent(
    postType: string,
    mode: string = 'manual',
  ): ChannelDayContentJson {
    return {
      mode: mode as ChannelDayContentJson['mode'],
      postType,
      caption: '',
      media: [],
      threadParts: [],
      templateIds: [],
      poll:
        postType === 'poll'
          ? { question: '', options: ['', ''], durationDays: 1 }
          : undefined,
    };
  }

  /**
   * Port of the frontend `mockAiCaption` (campaigns-mock-store.ts). Builds a
   * mock-realistic AI caption from the campaign's Autopilot config.
   */
  mockAiCaption(
    date: string,
    aiConfig: AiAutopilotConfigJson | null | undefined,
  ): string {
    const brief = aiConfig?.brief?.trim() ? aiConfig.brief.trim() : 'your campaign';
    const toneHint = aiConfig?.tone?.length
      ? ` in a ${aiConfig.tone.join(', ')} tone`
      : '';
    const cta = aiConfig?.guardrails?.mustIncludeCta
      ? ' Learn more — link in bio!'
      : '';
    return `AI draft for ${date} — ${brief}${toneHint} ✨${cta}`;
  }

  /**
   * Union of `channelId` across a set of slot rows — the pure core of
   * `refreshChannelCache`, extracted so it's directly unit-testable without a
   * DB.
   */
  computeChannelIdUnion(slots: Pick<CampaignSlotContent, 'channelId'>[]): string[] {
    return [...new Set(slots.map((s) => s.channelId))];
  }

  // ==========================================================================
  // Assembly
  // ==========================================================================

  /**
   * Loads a campaign row + its days + slots and assembles the nested
   * frontend `Campaign` shape, with computed `metrics` and `nextRunAt`.
   * Does NOT scope by workspace — callers that need workspace-scoping
   * (`getOne`) verify `workspaceId` before calling. Throws `NotFoundException`
   * if the id doesn't exist at all (used by Task 3/4 write flows immediately
   * after an insert/update, where the row is expected to exist).
   */
  async assembleCampaign(campaignId: string): Promise<CampaignDto> {
    const [row] = await db
      .select()
      .from(campaigns)
      .where(eq(campaigns.id, campaignId));

    if (!row) {
      throw new NotFoundException('Campaign not found');
    }

    return this.assembleFromRow(row);
  }

  private async assembleFromRow(row: Campaign): Promise<CampaignDto> {
    const [days, slots] = await Promise.all([
      db.select().from(campaignDays).where(eq(campaignDays.campaignId, row.id)),
      db
        .select()
        .from(campaignSlotContent)
        .where(eq(campaignSlotContent.campaignId, row.id)),
    ]);

    const briefs = await this.whatsAppBriefs([row]);
    return this.toDto(row, days, slots, briefs.get(row.id));
  }

  /** One query, and only when the list holds a WhatsApp campaign. */
  private async whatsAppBriefs(
    rows: Pick<Campaign, 'id' | 'type'>[],
  ): Promise<Map<string, WhatsAppCampaignBriefDto>> {
    const ids = rows.filter((r) => r.type === 'whatsapp').map((r) => r.id);
    return ids.length > 0 ? loadCampaignBriefs(db, ids) : new Map();
  }

  private toDto(
    row: Campaign,
    days: CampaignDay[],
    slots: CampaignSlotContent[],
    whatsapp: WhatsAppCampaignBriefDto | null = null,
  ): CampaignDto {
    const slotContent: CampaignSlotContentDto = {};
    const sync = readSync(row.sync);

    // Seed every known day (even with zero slots) so `skip` is represented.
    for (const day of days) {
      slotContent[day.date] = {
        channelContent: slotContent[day.date]?.channelContent ?? {},
        skip: day.skip,
      };
    }

    for (const slot of slots) {
      const existing = slotContent[slot.date] ?? { channelContent: {} };
      existing.channelContent[`${slot.channelId}@${slot.time}`] = {
        ...slot.content,
        time: slot.time,
        sync: slotSyncState(sync, slot),
        runtime: {
          slotStatus: slot.slotStatus,
          scheduledAt: slot.scheduledAt ? slot.scheduledAt.toISOString() : null,
          publishedAt: slot.publishedAt ? slot.publishedAt.toISOString() : null,
          lastError: slot.lastError ?? null,
        },
      };
      slotContent[slot.date] = existing;
    }

    const metrics = this.computeMetrics(days, slots);
    const nextRunAt = this.computeNextRun(row.schedule, row.status);

    return {
      id: row.id,
      workspaceId: row.workspaceId,
      createdById: row.createdById,
      name: row.name,
      description: row.description,
      type: row.type,
      status: row.status,
      channelIds: (row.channelIds as string[] | null) ?? [],
      platforms: (row.platforms as string[] | null) ?? [],
      schedule: row.schedule,
      contentSource: row.contentSource,
      aiConfig: row.aiConfig,
      libraryTemplateIds: (row.libraryTemplateIds as string[] | null) ?? [],
      slotContent,
      metrics,
      sync,
      whatsapp,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      launchedAt: row.launchedAt ? row.launchedAt.toISOString() : null,
      nextRunAt,
    };
  }

  // ==========================================================================
  // Read methods
  // ==========================================================================

  async list(
    workspaceId: string,
    filters: CampaignListFilters = {},
  ): Promise<CampaignDto[]> {
    const conditions = [eq(campaigns.workspaceId, workspaceId)];
    if (filters.status) {
      conditions.push(eq(campaigns.status, filters.status));
    }

    const rows = await db
      .select()
      .from(campaigns)
      .where(and(...conditions))
      .orderBy(desc(campaigns.createdAt));

    const filteredRows = filters.search
      ? rows.filter((r) => {
          const q = filters.search!.toLowerCase().trim();
          return (
            r.name.toLowerCase().includes(q) ||
            (r.description ?? '').toLowerCase().includes(q)
          );
        })
      : rows;

    if (filteredRows.length === 0) return [];

    const campaignIds = filteredRows.map((r) => r.id);

    const [days, slots, briefs] = await Promise.all([
      db
        .select()
        .from(campaignDays)
        .where(inArray(campaignDays.campaignId, campaignIds)),
      db
        .select()
        .from(campaignSlotContent)
        .where(inArray(campaignSlotContent.campaignId, campaignIds)),
      this.whatsAppBriefs(filteredRows),
    ]);

    const daysByCampaign = this.groupBy(days, (d) => d.campaignId);
    const slotsByCampaign = this.groupBy(slots, (s) => s.campaignId);

    return filteredRows.map((row) =>
      this.toDto(
        row,
        daysByCampaign.get(row.id) ?? [],
        slotsByCampaign.get(row.id) ?? [],
        briefs.get(row.id),
      ),
    );
  }

  /**
   * Non-draft campaigns whose span overlaps `[from, to]`, for the calendar
   * bars. SQL only pre-filters coarsely (the schedule's own dates, one day of
   * slack each side for the zone difference); the exact span is computed in
   * TS by `computeSpan` so the rule lives in one place. Queries: workspace
   * zone, campaigns, then ONE days query and ONE slots query for all the
   * candidates (never per campaign). `conn` lets a test pass a transaction.
   */
  async listSpans(
    workspaceId: string,
    from: Date,
    to: Date,
    now: Date = new Date(),
    conn: DbType = db,
  ): Promise<CampaignSpanDto[]> {
    const tz = await loadWorkspaceTimezone(conn, workspaceId);
    const windowStart = zonedClock(from, tz).date;
    const windowEnd = zonedClock(to, tz).date;

    const candidates = await conn
      .select({
        id: campaigns.id,
        name: campaigns.name,
        type: campaigns.type,
        status: campaigns.status,
        schedule: campaigns.schedule,
        channelIds: campaigns.channelIds,
      })
      .from(campaigns)
      .where(
        and(
          eq(campaigns.workspaceId, workspaceId),
          ne(campaigns.status, 'draft'),
          ne(campaigns.type, 'whatsapp'),
          // 2 days of slack: zones differ by up to 26h (UTC-12 vs UTC+14), so a
          // slot's local date can shift by up to 2 days against the schedule.
          sql`${campaigns.schedule}->>'startDate' <= ${addDays(windowEnd, 2)}`,
          sql`(${campaigns.schedule}->>'endDate' IS NULL OR ${campaigns.schedule}->>'endDate' >= ${addDays(windowStart, -2)})`,
        ),
      );
    if (candidates.length === 0) return [];

    const ids = candidates.map((c) => c.id);
    const [days, slots] = await Promise.all([
      conn
        .select({
          campaignId: campaignDays.campaignId,
          date: campaignDays.date,
          skip: campaignDays.skip,
        })
        .from(campaignDays)
        .where(inArray(campaignDays.campaignId, ids)),
      conn
        .select({
          campaignId: campaignSlotContent.campaignId,
          date: campaignSlotContent.date,
          time: campaignSlotContent.time,
          content: campaignSlotContent.content,
          scheduledAt: campaignSlotContent.scheduledAt,
          slotStatus: campaignSlotContent.slotStatus,
        })
        .from(campaignSlotContent)
        .where(inArray(campaignSlotContent.campaignId, ids)),
    ]);

    const groupByCampaign = <T extends { campaignId: string }>(rows: T[]) => {
      const out = new Map<string, T[]>();
      for (const row of rows) {
        const list = out.get(row.campaignId);
        if (list) list.push(row);
        else out.set(row.campaignId, [row]);
      }
      return out;
    };
    const daysBy = groupByCampaign(days);
    const slotsBy = groupByCampaign(slots);

    const spans: CampaignSpanDto[] = [];
    for (const { schedule, ...campaign } of candidates) {
      if (!isPostsSchedule(schedule)) continue;
      const campaignDaysRows = daysBy.get(campaign.id) ?? [];
      const campaignSlots = slotsBy.get(campaign.id) ?? [];
      const span = computeSpan({
        campaign: { schedule },
        slots: campaignSlots,
        skippedDates: new Set(
          campaignDaysRows.filter((d) => d.skip).map((d) => d.date),
        ),
        workspaceTz: tz,
        now,
      });
      const overlaps =
        span.startDate <= windowEnd &&
        (span.endDate === null || span.endDate >= windowStart);
      if (!overlaps) continue;
      const metrics = this.computeMetrics(campaignDaysRows, campaignSlots);
      spans.push({
        id: campaign.id,
        name: campaign.name,
        type: campaign.type as CampaignSpanDto['type'],
        status: campaign.status as CampaignSpanDto['status'],
        startDate: span.startDate,
        endDate: span.endDate,
        timezone: schedule.timezone,
        channelIds: (campaign.channelIds as string[] | null) ?? [],
        postsPlanned: metrics.postsPlanned,
        postsPublished: metrics.postsPublished,
        nextPostAt: span.nextPostAt,
        cadence: cadenceOf(schedule),
      });
    }
    return spans.sort(
      (a, b) =>
        a.startDate.localeCompare(b.startDate) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    );
  }

  async getOne(workspaceId: string, id: string): Promise<CampaignDto> {
    const [row] = await db
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.id, id), eq(campaigns.workspaceId, workspaceId)));

    if (!row) {
      throw new NotFoundException('Campaign not found');
    }

    // FIX (C2/M1): evergreen campaigns don't use campaignDays/
    // campaignSlotContent at all — assembleFromRow (the bulk/drip
    // assembler) would silently return a DTO with no categories[]/
    // upNext[]. Delegate to EvergreenService's own assembler, which knows
    // how to load categories + pool posts. `list()` intentionally does NOT
    // do this per-row (perf — the list view doesn't need the full pool),
    // only this single-campaign read does.
    if (row.type === 'evergreen') {
      return this.evergreen.assembleEvergreen(id) as unknown as Promise<CampaignDto>;
    }

    return this.assembleFromRow(row);
  }

  /**
   * The campaign for a write. A WhatsApp campaign has no days, slots or posts
   * and its own routes, so every route here refuses it before touching a row.
   */
  private async postsCampaign(
    workspaceId: string,
    id: string,
  ): Promise<PostsCampaignDto> {
    const { schedule, ...campaign } = await this.getOne(workspaceId, id);
    if (schedule && !isPostsSchedule(schedule)) {
      throw new ConflictException('This is a WhatsApp campaign.');
    }
    return { ...campaign, schedule };
  }

  async statusCounts(workspaceId: string): Promise<CampaignStatusCounts> {
    const rows = await db
      .select({ status: campaigns.status })
      .from(campaigns)
      .where(eq(campaigns.workspaceId, workspaceId));

    const counts: CampaignStatusCounts = {
      all: rows.length,
      draft: 0,
      scheduled: 0,
      active: 0,
      paused: 0,
      completed: 0,
      failed: 0,
    };

    for (const row of rows) {
      if ((CAMPAIGN_STATUSES as readonly string[]).includes(row.status)) {
        counts[row.status as keyof CampaignStatusCounts] += 1;
      }
    }

    return counts;
  }

  // ==========================================================================
  // Write methods — CRUD, lifecycle, days & slots.
  //
  // Every method here re-derives a fresh `CampaignDto` via `assembleCampaign`
  // after mutating, mirroring the frontend mock store's `return
  // delay(snapshot(c))` pattern. Every method that isn't a bare insert first
  // scopes to `workspaceId` via `getOne` (throws 404 if the campaign doesn't
  // belong to the workspace) before touching any row.
  // ==========================================================================

  /** Creates a Simple (type `'bulk'`) campaign as a draft. Each channel in
   *  `channelIds` gets an empty post on every posting day, ready to write;
   *  the campaign and its posts are saved together or not at all. */
  async createSimple(
    workspaceId: string,
    userId: string,
    dto: CreateSimpleCampaignDto,
  ): Promise<CampaignDto> {
    const schedule: CampaignScheduleJson = {
      type: 'bulk',
      startDate: dto.startDate,
      endDate: dto.endDate,
      defaultTime: dto.defaultTime,
      timezone: dto.timezone,
      blackoutDates: [],
      skipWeekends: dto.skipWeekends,
    };
    const channelIds = [...new Set(dto.channelIds ?? [])];
    if (channelIds.length > 0) this.assertAtMostAYear(schedule);
    const platforms = await this.platformsInWorkspace(workspaceId, channelIds);
    const dates = channelIds.length > 0 ? postingDates(schedule) : [];

    const id = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(campaigns)
        .values({
          workspaceId,
          createdById: userId,
          name: dto.name,
          description: dto.description?.trim() ? dto.description.trim() : null,
          type: 'bulk',
          status: 'draft',
          schedule,
          contentSource: 'manual',
          aiConfig: null,
          libraryTemplateIds: [],
          // The channels in use are read from the posts: none on a campaign
          // whose days are all weekends off.
          channelIds: dates.length > 0 ? channelIds : [],
          platforms: dates.length > 0 ? platforms : [],
        })
        .returning();
      await this.insertSlots(
        { id: row.id, schedule },
        dates.flatMap((date) =>
          channelIds.map((channelId) => ({
            date,
            channelId,
            content: this.emptyChannelDayContent('text', 'manual'),
          })),
        ),
        tx,
      );
      return row.id;
    });

    return this.assembleCampaign(id);
  }

  /** The create dialog offers up to 365 days; more would only be a mistake. */
  private assertAtMostAYear(schedule: { startDate: string; endDate: string }) {
    const days =
      (Date.parse(schedule.endDate) - Date.parse(schedule.startDate)) /
      86_400_000;
    if (days >= 366) {
      throw new BadRequestException('A campaign can run for up to a year.');
    }
  }

  /** The platforms of `channelIds`; 400 if one is not this workspace's. */
  private async platformsInWorkspace(
    workspaceId: string,
    channelIds: string[],
  ): Promise<string[]> {
    if (channelIds.length === 0) return [];
    const rows = await db
      .select({
        id: socialMediaChannels.id,
        platform: socialMediaChannels.platform,
      })
      .from(socialMediaChannels)
      .where(
        and(
          inArray(socialMediaChannels.id, channelIds.map(Number)),
          eq(socialMediaChannels.workspaceId, workspaceId),
          ne(socialMediaChannels.connectionStatus, 'disconnected'),
        ),
      );
    const platformById = new Map(rows.map((r) => [String(r.id), r.platform]));
    if (channelIds.some((id) => !platformById.has(id))) {
      throw new BadRequestException(
        'One of the channels is no longer connected to this workspace.',
      );
    }
    return [...new Set(channelIds.map((id) => platformById.get(id)!))];
  }

  /** Every yyyy-MM-dd in [start,end] whose weekday ∈ weekdays, minus blackout,
   *  in chronological order. `maxPostCount` caps total SLOTS (days × times), so
   *  the day cap is ceil(maxPostCount / timesPerDay). */
  private materializeDripDates(
    startDate: string,
    endDate: string,
    weekdays: number[],
    blackout: string[],
    timesPerDay: number,
    maxPostCount?: number,
  ): string[] {
    const wanted = new Set(weekdays);
    const skip = new Set(blackout);
    const out: string[] = [];
    let cursor = this.parseIsoDate(startDate);
    const end = this.parseIsoDate(endDate);
    if (!cursor || !end) return out;

    const dayCap =
      maxPostCount && timesPerDay > 0
        ? Math.ceil(maxPostCount / timesPerDay)
        : Infinity;

    // Guard against a pathological range; the schedule window is user-bounded.
    for (let i = 0; i < 3660 && cursor <= end && out.length < dayCap; i += 1) {
      const iso = this.toIsoDate(cursor);
      if (wanted.has(cursor.getDay()) && !skip.has(iso)) out.push(iso);
      cursor = this.addDays(cursor, 1);
    }
    return out;
  }

  /** Creates a Drip (type `'drip'`) campaign as a draft and materializes its
   *  `campaign_days` rows from the weekday/times/blackout/maxPostCount rules.
   *  Like `createSimple` it does NOT pre-create slot-content rows — those are
   *  added per channel-day via `addEvent`. */
  async createDrip(
    workspaceId: string,
    userId: string,
    dto: CreateDripCampaignDto,
  ): Promise<CampaignDto> {
    const blackout = dto.blackoutDates ?? [];
    const schedule: CampaignScheduleJson = {
      type: 'drip',
      startDate: dto.startDate,
      endDate: dto.endDate,
      weekdays: [...dto.weekdays].sort((a, b) => a - b),
      times: [...dto.times].sort(),
      timezone: dto.timezone,
      blackoutDates: blackout,
      ...(dto.maxPostCount != null ? { maxPostCount: dto.maxPostCount } : {}),
    };

    const [row] = await db
      .insert(campaigns)
      .values({
        workspaceId,
        createdById: userId,
        name: dto.name,
        description: dto.description?.trim() ? dto.description.trim() : null,
        type: 'drip',
        status: 'draft',
        schedule,
        contentSource: 'manual',
        aiConfig: null,
        libraryTemplateIds: [],
        channelIds: [],
        platforms: [],
      })
      .returning();

    const dates = this.materializeDripDates(
      dto.startDate,
      dto.endDate,
      schedule.weekdays,
      blackout,
      schedule.times.length,
      dto.maxPostCount,
    );
    if (dates.length > 0) {
      await db
        .insert(campaignDays)
        .values(dates.map((date) => ({ campaignId: row.id, date })));
    }

    return this.assembleCampaign(row.id);
  }

  /** The default fire time for a slot when the caller doesn't specify one:
   *  bulk campaigns use the schedule's `defaultTime`; drip/evergreen use the
   *  first (earliest, since `times` is stored sorted) of their `times`.
   *  NOTE: `schedule.perDayTimes`/`schedule.times` are now display-only (read
   *  by `computeNextRun`) and are NOT consulted on the publish path — each
   *  materialized slot carries its own `time` column, which the launch/resume
   *  flows and `CampaignStatusSyncListener` key off of. */
  private resolveDefaultTime(schedule: PostsScheduleJson): string {
    return schedule.type === 'bulk'
      ? schedule.defaultTime
      : (schedule.times[0] ?? '09:00');
  }

  /**
   * Patches name/description/contentSource/aiConfig/libraryTemplateIds +
   * bulk-schedule fields (defaultTime/skipWeekends/blackoutDates/dates).
   * `channelIds`/`platforms` in the DTO are accepted but ignored — they're always recomputed by
   * `refreshChannelCache` on the next slot change, same as the mock store
   * (which only writes them from `addEvent`, never from `updateCampaign`
   * directly — the patch fields exist on the type but the caller-facing
   * builder never sends them for a live campaign).
   */
  async update(
    workspaceId: string,
    id: string,
    patch: UpdateCampaignDto,
  ): Promise<CampaignDto> {
    const existing = await this.postsCampaign(workspaceId, id);

    const updates: Partial<Campaign> = {
      updatedAt: new Date(),
    };
    if (patch.name !== undefined) updates.name = patch.name;
    if (patch.description !== undefined) updates.description = patch.description;
    if (patch.contentSource !== undefined) updates.contentSource = patch.contentSource;
    if (patch.aiConfig !== undefined) updates.aiConfig = patch.aiConfig;

    if (patch.libraryTemplateIds !== undefined) {
      await this.assertTemplatesInWorkspace(workspaceId, patch.libraryTemplateIds);
      updates.libraryTemplateIds = patch.libraryTemplateIds;
    }

    const schedule = this.patchedSchedule(existing, patch);
    if (schedule) {
      updates.schedule = schedule;
      await this.clearDaysOutside(existing, schedule);
    }

    await db.update(campaigns).set(updates).where(eq(campaigns.id, id));

    if (schedule && existing.schedule.type === 'bulk') {
      await this.moveToNewTime(id, existing.schedule, schedule);
      // A day that is back on, or new, gets the posts the others have.
      const before = new Set(postingDates(existing.schedule));
      await this.fillNewDays(
        id,
        postingDates(schedule).filter((d) => !before.has(d)),
      );
    }

    return this.assembleCampaign(id);
  }

  /** The bulk schedule with the patch on it; null when nothing changes. */
  private patchedSchedule(
    existing: PostsCampaignDto,
    patch: UpdateCampaignDto,
  ): BulkSchedule | null {
    if (existing.schedule.type !== 'bulk') return null;
    const current = existing.schedule;
    const next: BulkSchedule = {
      ...current,
      defaultTime: patch.scheduleDefaultTime ?? current.defaultTime,
      skipWeekends: patch.skipWeekends ?? current.skipWeekends,
      blackoutDates: patch.blackoutDates ?? current.blackoutDates,
      startDate: patch.startDate ?? current.startDate,
      endDate: patch.endDate ?? current.endDate,
    };
    const isSame = (Object.keys(next) as (keyof BulkSchedule)[]).every(
      (k) => JSON.stringify(next[k]) === JSON.stringify(current[k]),
    );
    if (isSame) return null;
    if (existing.status === 'active') {
      throw new ConflictException(
        'Pause the campaign to change its dates or time.',
      );
    }
    if (next.endDate < next.startDate) {
      throw new BadRequestException(
        'The end date must not be before the start date.',
      );
    }
    this.assertAtMostAYear(next);
    return next;
  }

  /** Days the new dates leave out lose their empty posts. A written post there
   *  stops the change: it would vanish from the builder unseen. */
  private async clearDaysOutside(
    existing: PostsCampaignDto,
    schedule: BulkSchedule,
  ): Promise<void> {
    const { startDate, endDate } = schedule;
    const { schedule: before } = existing;
    if (
      before.type === 'bulk' &&
      startDate <= before.startDate &&
      endDate >= before.endDate
    ) {
      return;
    }
    const outside = (await this.loadSlots(existing.id)).filter(
      (s) => s.date < startDate || s.date > endDate,
    );
    const kept = outside.filter(
      (s) => s.slotStatus !== 'pending' || this.isSlotFilled(s.content),
    );
    if (kept.length > 0) {
      const dates = [...new Set(kept.map((s) => s.date))].sort();
      throw new ConflictException({
        code: 'CAMPAIGN_DAYS_WRITTEN',
        dates,
        message:
          dates.length === 1
            ? 'A day outside the new dates has a post. Remove that day first.'
            : `${dates.length} days outside the new dates have posts. Remove those days first.`,
      });
    }
    await db
      .delete(campaignDays)
      .where(
        and(
          eq(campaignDays.campaignId, existing.id),
          or(lt(campaignDays.date, startDate), gt(campaignDays.date, endDate)),
        ),
      );
    if (outside.length === 0) return;
    await db.delete(campaignSlotContent).where(
      inArray(
        campaignSlotContent.id,
        outside.map((s) => s.id),
      ),
    );
    await this.refreshChannelCache(existing.id);
  }

  /** Posts at the campaign's old time follow it to the new one; a post with
   *  its own time, or one that already went out, keeps it. */
  private async moveToNewTime(
    id: string,
    before: BulkSchedule,
    after: BulkSchedule,
  ): Promise<void> {
    if (before.defaultTime === after.defaultTime) return;
    const slots = await this.loadSlots(id);
    const atNewTime = new Set(
      slots
        .filter((s) => s.time === after.defaultTime)
        .map((s) => `${s.date}|${s.channelId}`),
    );
    const ids = slots
      .filter(
        (s) =>
          s.time === before.defaultTime &&
          s.slotStatus === 'pending' &&
          !atNewTime.has(`${s.date}|${s.channelId}`),
      )
      .map((s) => s.id);
    if (ids.length === 0) return;
    await db
      .update(campaignSlotContent)
      .set({ time: after.defaultTime, updatedAt: new Date() })
      .where(inArray(campaignSlotContent.id, ids));
  }

  /** Days that just became posting days: the synced posts, and an empty post
   *  for every other channel, as a new campaign's days have. */
  private async fillNewDays(id: string, dates: string[]): Promise<void> {
    if (dates.length === 0) return;
    await this.fillSyncedDays(id, dates);
    const [row] = await db.select().from(campaigns).where(eq(campaigns.id, id));
    if (!row || row.type !== 'bulk' || row.status === 'active') return;
    const { schedule } = row;
    if (!isPostsSchedule(schedule)) return;
    const taken = new Set(
      (await this.loadSlots(id)).map((s) => `${s.date}|${s.channelId}`),
    );
    await this.insertSlots(
      { id, schedule },
      dates.flatMap((date) =>
        (row.channelIds ?? [])
          .filter((channelId) => !taken.has(`${date}|${channelId}`))
          .map((channelId) => ({
            date,
            channelId,
            content: this.emptyChannelDayContent('text', row.contentSource),
          })),
      ),
    );
  }

  async remove(workspaceId: string, id: string): Promise<void> {
    await this.postsCampaign(workspaceId, id);
    await db.delete(campaigns).where(eq(campaigns.id, id));
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────

  /**
   * Loads a campaign's raw `createdById` column — not exposed on the public
   * `CampaignDto` (see Task 4 note). Used by `launch` (and reused by
   * `pause`/`resume`/rescheduling flows) whenever the write path needs the
   * original creator rather than the DTO's caller-facing shape.
   */
  private async loadCreatedById(id: string): Promise<string> {
    const [row] = await db
      .select({ createdById: campaigns.createdById })
      .from(campaigns)
      .where(eq(campaigns.id, id));

    if (!row) {
      throw new NotFoundException('Campaign not found');
    }

    return row.createdById;
  }

  /** Publishable = slot is filled, its day is not skipped, its slot isn't
   *  already claimed by a prior launch/resume (`slotStatus` is `pending` —
   *  the column is `NOT NULL DEFAULT 'pending'`, so a freshly-inserted slot
   *  with no explicit status is still 'pending'), and if AI-mode its
   *  aiSubState is 'approved'. Returns slot id/date/channelId/content. */
  private async collectPublishableSlots(campaignId: string): Promise<
    { slotId: string; date: string; channelId: string; time: string; content: ChannelDayContentJson }[]
  > {
    const [days, slots] = await Promise.all([
      db.select().from(campaignDays).where(eq(campaignDays.campaignId, campaignId)),
      db
        .select()
        .from(campaignSlotContent)
        .where(eq(campaignSlotContent.campaignId, campaignId)),
    ]);
    const skipped = new Set(days.filter((d) => d.skip).map((d) => d.date));
    return slots
      .filter((s) => !skipped.has(s.date))
      .filter((s) => s.slotStatus === 'pending' || s.slotStatus == null)
      .filter((s) => this.isSlotFilled(s.content))
      .filter((s) => s.content.mode !== 'ai' || s.content.aiSubState === 'approved')
      .map((s) => ({
        slotId: s.id,
        date: s.date,
        channelId: s.channelId,
        time: s.time,
        content: s.content,
      }));
  }

  /** channelId (stringified numeric) → platform. Missing/deleted channels are
   *  absent from the map, so the caller skips them. */
  private async resolveSlotChannels(channelIds: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(channelIds)];
    const numericIds = unique.map((c) => Number(c)).filter((n) => Number.isFinite(n));
    if (numericIds.length === 0) return new Map();
    const rows = await db
      .select({ id: socialMediaChannels.id, platform: socialMediaChannels.platform })
      .from(socialMediaChannels)
      .where(inArray(socialMediaChannels.id, numericIds));
    return new Map(rows.map((r) => [String(r.id), r.platform]));
  }

  /**
   * Preflights the campaign for publishable content, resolves each slot's
   * channel to a platform, computes the due schedule per date (Task 2), then
   * materializes + enqueues each due slot as a real post (Task 3). Past-due
   * or excluded (blackout/weekend) dates and slots whose channel no longer
   * resolves are marked `skipped` rather than blocking the whole launch.
   * Sets the campaign to `active` with `launchedAt` once all slots are
   * processed.
   */
  async launch(
    workspaceId: string,
    id: string,
    actorId: string,
  ): Promise<CampaignDto | EvergreenCampaignDto> {
    const campaign = await this.postsCampaign(workspaceId, id); // 404 if wrong workspace
    // Every type, evergreen included, before anything is written.
    await this.assertMayActivate(workspaceId, actorId);

    // Evergreen campaigns have a wholly different lifecycle model (category
    // rotation arming, not day/slot materialization) — delegate to
    // EvergreenService and return immediately so the bulk/drip logic below
    // is byte-for-byte unchanged for type !== 'evergreen'.
    if (campaign.type === 'evergreen') {
      return this.evergreen.launch(workspaceId, id);
    }

    // Idempotency guard: a campaign that's already active must not be
    // relaunched (double-click, retry, launch->pause->launch race) — that
    // would re-materialize every still-`scheduled` slot into a NEW orphan
    // post and clobber the slot->post linkage. `collectPublishableSlots`
    // also excludes non-`pending` slots as a second line of defense.
    if (campaign.status === 'active') {
      throw new BadRequestException('Campaign is already launched.');
    }

    // Preflight: gather publishable slots (filled + day not skipped + AI approved).
    const publishable = await this.collectPublishableSlots(id);
    if (publishable.length === 0) {
      throw new BadRequestException(
        'This campaign has no publishable content. Add at least one filled post before launching.',
      );
    }

    const createdById = await this.loadCreatedById(id);

    // Resolve platform per channel; reject if a referenced channel is gone.
    const channelMap = await this.resolveSlotChannels(
      publishable.map((s) => s.channelId),
    );

    const slotKeys = publishable.map((s) => ({ date: s.date, time: s.time }));
    const { due, pastDue } = computeSlotSchedule(campaign.schedule, slotKeys, new Date());
    const dueByKey = new Map(due.map((d) => [`${d.date}|${d.time}`, d.scheduledAt]));
    const pastDueSet = new Set(pastDue.map((p) => `${p.date}|${p.time}`));

    for (const slot of publishable) {
      // Past-due (or blackout/weekend-excluded → not in `due`) → skip.
      const slotKey = `${slot.date}|${slot.time}`;
      const scheduledAt = dueByKey.get(slotKey);
      if (!scheduledAt || pastDueSet.has(slotKey)) {
        await db
          .update(campaignSlotContent)
          .set({ slotStatus: 'skipped', updatedAt: new Date() })
          .where(eq(campaignSlotContent.id, slot.slotId));
        continue;
      }
      const platform = channelMap.get(slot.channelId);
      if (!platform) {
        await db
          .update(campaignSlotContent)
          .set({ slotStatus: 'skipped', lastError: 'Channel unavailable', updatedAt: new Date() })
          .where(eq(campaignSlotContent.id, slot.slotId));
        continue;
      }

      let materialized: { postId: string; jobId: string };
      try {
        materialized = await this.publishing.materializeAndEnqueue({
          workspaceId,
          createdById,
          campaignId: id,
          date: slot.date,
          channelId: slot.channelId,
          time: slot.time,
          content: slot.content,
          platform,
          scheduledAt,
          destination: slot.content.destination,
        });
      } catch (err) {
        // At the plan's scheduling cap for this channel. Mark the slot and
        // keep launching the rest, exactly as an unavailable channel does
        // above — aborting here would leave the campaign half-launched and
        // never marked active.
        if (err instanceof QueueLimitReachedError) {
          await db
            .update(campaignSlotContent)
            .set({
              slotStatus: 'skipped',
              lastError: err.message,
              updatedAt: new Date(),
            })
            .where(eq(campaignSlotContent.id, slot.slotId));
          continue;
        }
        throw err;
      }

      const { postId, jobId } = materialized;

      await db
        .update(campaignSlotContent)
        .set({ postId, jobId, scheduledAt, slotStatus: 'scheduled', updatedAt: new Date() })
        .where(eq(campaignSlotContent.id, slot.slotId));
    }

    await db
      .update(campaigns)
      .set({ status: 'active', launchedAt: new Date(), updatedAt: new Date() })
      .where(eq(campaigns.id, id));

    return this.assembleCampaign(id);
  }

  /**
   * Guards edits on a launched (`active`) campaign's slot once it has
   * already fired — `publishing`/`published`/`failed`/`skipped`. Draft (and
   * any other non-`active`) campaigns are unguarded since nothing has been
   * enqueued yet; still-`pending`/`scheduled` slots on an active campaign
   * remain editable since they haven't gone out. Throws `ConflictException`
   * otherwise so callers (Tasks 2-4) can 409 instead of corrupting a fired
   * post.
   */
  private assertLaunchedSlotEditable(campaignStatus: string, slotStatus: string): void {
    if (campaignStatus !== 'active') return; // draft/scheduled/paused/etc. — unguarded
    const readOnly = ['publishing', 'published', 'failed', 'skipped'];
    if (readOnly.includes(slotStatus)) {
      throw new ConflictException(
        slotStatus === 'skipped'
          ? 'This post was skipped and can no longer be edited.'
          : 'This post has already been published and can no longer be edited.',
      );
    }
  }

  /**
   * Cancels the enqueued job and deletes the not-yet-fired `posts` row for
   * one slot (mirrors `pause`, race-safe on `posts.status = 'scheduled'`).
   * Returns `false` if the post already flipped to publishing (0 rows
   * deleted) — the caller must abort with 409 rather than re-materialize a
   * fired post.
   */
  private async cancelAndClearSlotPost(slot: {
    jobId: string | null;
    postId: string | null;
  }): Promise<boolean> {
    if (slot.jobId) await this.publishing.cancelSlotJob(slot.jobId);
    if (slot.postId) {
      const deleted = await db
        .delete(posts)
        .where(and(eq(posts.id, slot.postId), eq(posts.status, 'scheduled')))
        .returning({ id: posts.id });
      if (deleted.length === 0) return false; // already publishing/published
    }
    return true;
  }

  /**
   * Cancels the still-pending BullMQ job (and deletes the not-yet-published
   * `posts` row) behind every `scheduled` slot, then resets those slots back
   * to `pending` so `resume` can re-materialize them later. Already
   * `published`/`publishing`/`failed`/`skipped` slots are left untouched —
   * pause only pulls back work that hasn't fired yet.
   */
  async pause(
    workspaceId: string,
    id: string,
  ): Promise<CampaignDto | EvergreenCampaignDto> {
    const campaign = await this.postsCampaign(workspaceId, id); // 404 if wrong workspace

    if (campaign.type === 'evergreen') {
      return this.evergreen.pause(workspaceId, id);
    }

    const slots = await db
      .select()
      .from(campaignSlotContent)
      .where(
        and(eq(campaignSlotContent.campaignId, id), eq(campaignSlotContent.slotStatus, 'scheduled')),
      );

    for (const slot of slots) {
      if (slot.jobId) await this.publishing.cancelSlotJob(slot.jobId);
      // Remove the not-yet-published post so it can't fire, and reset the
      // slot. Guard on posts.status = 'scheduled' so we never delete a post
      // that's already mid-publish (status flips to 'publishing' the moment
      // the worker picks it up) — deleting an in-flight post would make the
      // finalizer's `returning()` come back empty after the content already
      // went live on the platform.
      if (slot.postId) {
        await db
          .delete(posts)
          .where(and(eq(posts.id, slot.postId), eq(posts.status, 'scheduled')));
      }
      await db
        .update(campaignSlotContent)
        .set({
          slotStatus: 'pending',
          postId: null,
          jobId: null,
          scheduledAt: null,
          updatedAt: new Date(),
        })
        .where(eq(campaignSlotContent.id, slot.id));
    }

    await db.update(campaigns).set({ status: 'paused', updatedAt: new Date() }).where(eq(campaigns.id, id));
    return this.assembleCampaign(id);
  }

  /**
   * Re-materializes + re-enqueues every `pending` slot that's still
   * publishable (filled + AI-approved-or-not-AI + its day not skipped — same
   * publishable rule `collectPublishableSlots` applies for `launch`) and
   * whose date is due per the campaign's schedule. Past-due dates or slots
   * whose channel no longer resolves are left `pending` (same skip behaviour
   * as `launch`) rather than blocking the whole resume.
   */
  async resume(
    workspaceId: string,
    id: string,
    actorId: string,
  ): Promise<CampaignDto | EvergreenCampaignDto> {
    const campaign = await this.postsCampaign(workspaceId, id); // 404 if wrong workspace
    // Resume re-materializes pending slots: an activation like launch.
    await this.assertMayActivate(workspaceId, actorId);

    if (campaign.type === 'evergreen') {
      return this.evergreen.resume(workspaceId, id);
    }

    const createdById = await this.loadCreatedById(id);

    const [days, pendingSlots] = await Promise.all([
      db.select().from(campaignDays).where(eq(campaignDays.campaignId, id)),
      db
        .select()
        .from(campaignSlotContent)
        .where(
          and(eq(campaignSlotContent.campaignId, id), eq(campaignSlotContent.slotStatus, 'pending')),
        ),
    ]);
    const skipped = new Set(days.filter((d) => d.skip).map((d) => d.date));

    const publishable = pendingSlots.filter(
      (s) =>
        !skipped.has(s.date) &&
        this.isSlotFilled(s.content) &&
        (s.content.mode !== 'ai' || s.content.aiSubState === 'approved'),
    );

    const channelMap = await this.resolveSlotChannels(publishable.map((s) => s.channelId));
    const slotKeys = publishable.map((s) => ({ date: s.date, time: s.time }));
    const { due } = computeSlotSchedule(campaign.schedule, slotKeys, new Date());
    const dueByKey = new Map(due.map((d) => [`${d.date}|${d.time}`, d.scheduledAt]));

    for (const slot of publishable) {
      const scheduledAt = dueByKey.get(`${slot.date}|${slot.time}`);
      const platform = channelMap.get(slot.channelId);
      if (!scheduledAt || !platform) continue; // past-due/unavailable stays pending

      let materialized: { postId: string; jobId: string };
      try {
        materialized = await this.publishing.materializeAndEnqueue({
          workspaceId,
          createdById,
          campaignId: id,
          date: slot.date,
          channelId: slot.channelId,
          time: slot.time,
          content: slot.content,
          platform,
          scheduledAt,
          destination: slot.content.destination,
        });
      } catch (err) {
        // At the plan's scheduling cap: leave the slot pending and move on,
        // the same as a past-due or unavailable channel on the line above. A
        // later run picks it up once a scheduled post publishes and frees a
        // slot, which is exactly what the cap means.
        if (err instanceof QueueLimitReachedError) continue;
        throw err;
      }

      const { postId, jobId } = materialized;

      await db
        .update(campaignSlotContent)
        .set({ postId, jobId, scheduledAt, slotStatus: 'scheduled', updatedAt: new Date() })
        .where(eq(campaignSlotContent.id, slot.id));
    }

    await db.update(campaigns).set({ status: 'active', updatedAt: new Date() }).where(eq(campaigns.id, id));
    return this.assembleCampaign(id);
  }

  /**
   * Copies the campaign row + all its days + all its slots under a new id.
   * Name gets a " (copy)" suffix, status resets to `draft`. Metrics aren't
   * stored (they're computed on assembly) so there's nothing to reset there.
   */
  async duplicate(
    workspaceId: string,
    userId: string,
    id: string,
  ): Promise<CampaignDto> {
    const source = await this.postsCampaign(workspaceId, id);

    const [copyRow] = await db
      .insert(campaigns)
      .values({
        workspaceId,
        createdById: userId,
        name: `${source.name} (copy)`,
        description: source.description,
        type: source.type,
        status: 'draft',
        schedule: source.schedule,
        contentSource: source.contentSource,
        aiConfig: source.aiConfig,
        libraryTemplateIds: source.libraryTemplateIds,
        channelIds: source.channelIds,
        platforms: source.platforms,
        sync: source.sync,
      })
      .returning();

    const [sourceDays, sourceSlots] = await Promise.all([
      db.select().from(campaignDays).where(eq(campaignDays.campaignId, id)),
      db
        .select()
        .from(campaignSlotContent)
        .where(eq(campaignSlotContent.campaignId, id)),
    ]);

    if (sourceDays.length > 0) {
      await db.insert(campaignDays).values(
        sourceDays.map((d) => ({
          campaignId: copyRow.id,
          date: d.date,
          skip: d.skip,
        })),
      );
    }

    if (sourceSlots.length > 0) {
      await db.insert(campaignSlotContent).values(
        sourceSlots.map((s) => ({
          campaignId: copyRow.id,
          date: s.date,
          channelId: s.channelId,
          time: s.time,
          content: s.content,
          syncOwn: s.syncOwn,
        })),
      );
    }

    return this.assembleCampaign(copyRow.id);
  }

  // ── Days ──────────────────────────────────────────────────────────────────

  private async ensureDayRow(campaignId: string, date: string): Promise<void> {
    const [existing] = await db
      .select({ id: campaignDays.id })
      .from(campaignDays)
      .where(
        and(eq(campaignDays.campaignId, campaignId), eq(campaignDays.date, date)),
      );

    if (!existing) {
      await db.insert(campaignDays).values({ campaignId, date });
    }
  }

  async addDay(workspaceId: string, id: string, date: string): Promise<CampaignDto> {
    const campaign = await this.postsCampaign(workspaceId, id);
    const isNew = await this.openDay(campaign, date);
    await this.ensureDayRow(id, date);
    if (isNew) await this.fillNewDays(id, [date]);
    else await this.fillSyncedDays(id, [date]);
    await this.touch(id);
    return this.assembleCampaign(id);
  }

  /** Copies the posts of `date` onto `target`, at their own times. */
  async duplicateDay(
    workspaceId: string,
    id: string,
    date: string,
    target: string,
  ): Promise<CampaignDto> {
    const campaign = await this.postsCampaign(workspaceId, id);
    if (campaign.status === 'active') {
      throw new ConflictException('Pause the campaign to add a day.');
    }
    const slots = await this.loadSlots(id);
    const source = slots.filter((s) => s.date === date);
    if (source.length === 0) {
      throw new NotFoundException('This day has no posts to copy.');
    }
    if (slots.some((s) => s.date === target)) {
      throw new ConflictException('That day already has posts.');
    }
    await this.openDay(campaign, target);
    await this.ensureDayRow(id, target);
    await db
      .insert(campaignSlotContent)
      .values(
        source.map((s) => ({
          campaignId: id,
          date: target,
          channelId: s.channelId,
          time: s.time,
          content: s.content,
          syncOwn: s.syncOwn,
        })),
      )
      .onConflictDoNothing();
    await this.touch(id);
    return this.assembleCampaign(id);
  }

  /** Makes `date` a day the campaign posts on. True when it was not one. */
  private async openDay(campaign: PostsCampaignDto, date: string): Promise<boolean> {
    const { schedule } = campaign;
    if (schedule.type !== 'bulk') return false;
    if (postingDates(schedule).includes(date)) return false;
    if (campaign.status === 'active') {
      throw new ConflictException('Pause the campaign to add a day.');
    }
    const next = withPostingDay(schedule, date);
    if (!next) {
      throw new BadRequestException(
        'This campaign skips weekends. Pick a weekday.',
      );
    }
    this.assertAtMostAYear(next);
    await db
      .update(campaigns)
      .set({ schedule: next })
      .where(eq(campaigns.id, campaign.id));
    return true;
  }

  private async touch(id: string): Promise<void> {
    await db
      .update(campaigns)
      .set({ updatedAt: new Date() })
      .where(eq(campaigns.id, id));
  }

  async removeDay(workspaceId: string, id: string, date: string): Promise<CampaignDto> {
    const campaign = await this.postsCampaign(workspaceId, id);
    // Its queued posts would go out with nothing left here to stop them.
    if (campaign.status === 'active') {
      throw new ConflictException('Pause the campaign to remove a day.');
    }
    const hasGoneOut = (await this.loadSlots(id)).some(
      (s) =>
        s.date === date && ['publishing', 'published'].includes(s.slotStatus),
    );
    if (hasGoneOut) {
      throw new ConflictException(
        'Posts on this day have already gone out, so it stays.',
      );
    }
    if (
      campaign.schedule.type === 'bulk' &&
      postingDates(campaign.schedule).includes(date)
    ) {
      const next = withoutPostingDay(campaign.schedule, date);
      if (!next) {
        throw new ConflictException('A campaign needs at least one day.');
      }
      await db
        .update(campaigns)
        .set({ schedule: next })
        .where(eq(campaigns.id, id));
    }
    await db
      .delete(campaignDays)
      .where(and(eq(campaignDays.campaignId, id), eq(campaignDays.date, date)));
    await db
      .delete(campaignSlotContent)
      .where(
        and(eq(campaignSlotContent.campaignId, id), eq(campaignSlotContent.date, date)),
      );
    await this.touch(id);
    await this.refreshChannelCache(id);
    return this.assembleCampaign(id);
  }

  async setDaySkip(
    workspaceId: string,
    id: string,
    date: string,
    skip: boolean,
  ): Promise<CampaignDto> {
    await this.postsCampaign(workspaceId, id);
    await this.ensureDayRow(id, date);
    await db
      .update(campaignDays)
      .set({ skip })
      .where(and(eq(campaignDays.campaignId, id), eq(campaignDays.date, date)));
    await db
      .update(campaigns)
      .set({ updatedAt: new Date() })
      .where(eq(campaigns.id, id));
    return this.assembleCampaign(id);
  }

  // ── Events (slots) ───────────────────────────────────────────────────────

  /**
   * Upserts a slot row with a blank `emptyChannelDayContent` payload, ensures
   * the day row exists, then refreshes the channel cache — channels are added
   * per-day (no separate campaign-level picker), so the campaign's channel
   * set is the union of channels used on any day (mock store comment,
   * reproduced here).
   */
  async addEvent(
    workspaceId: string,
    id: string,
    dto: AddEventDto,
  ): Promise<CampaignDto> {
    const campaign = await this.postsCampaign(workspaceId, id);

    const [camp] = await db
      .select({ status: campaigns.status })
      .from(campaigns)
      .where(eq(campaigns.id, id));
    if ((camp?.status ?? 'draft') === 'active') {
      throw new ConflictException(
        'This campaign is already launched — you can edit scheduled posts but not add new ones.',
      );
    }

    await this.ensureDayRow(id, dto.date);

    // A synced channel joins with the post its other days already have.
    const sync = readSync(campaign.sync);
    const isSynced = isChannelSynced(sync, dto.channelId);
    const syncedSlots = isSynced ? await this.loadSlots(id) : [];
    const content =
      syncedContent(sync, syncedSlots, dto.channelId) ??
      withCampaignPost(
        sync,
        syncedSlots,
        this.emptyChannelDayContent(
          dto.postType ?? 'text',
          campaign.contentSource,
        ),
      );

    const slotTime = dto.time ?? this.resolveDefaultTime(campaign.schedule);

    // Match key: include `time` ONLY when the caller explicitly supplied one
    // (drip's genuinely multi-slot-per-(date,channel) case). Bulk is inherently
    // single-slot-per-(date,channel) and never sends `time`, so it must match on
    // (date,channel) alone — a `defaultTime` edit mutates schedule.defaultTime
    // WITHOUT backfilling existing slot rows' `time`, so keying the lookup on the
    // freshly-resolved default would miss the existing slot and insert a
    // duplicate (→ double post at launch). The INSERT below still writes the
    // resolved `time` column regardless.
    const [existingSlot] = await db
      .select({ id: campaignSlotContent.id })
      .from(campaignSlotContent)
      .where(
        and(
          eq(campaignSlotContent.campaignId, id),
          eq(campaignSlotContent.date, dto.date),
          eq(campaignSlotContent.channelId, dto.channelId),
          ...(dto.time ? [eq(campaignSlotContent.time, dto.time)] : []),
        ),
      );

    if (existingSlot) {
      await db
        .update(campaignSlotContent)
        .set({
          content,
          ...(isSynced ? { syncOwn: false } : {}),
          updatedAt: new Date(),
        })
        .where(eq(campaignSlotContent.id, existingSlot.id));
    } else {
      await db.insert(campaignSlotContent).values({
        campaignId: id,
        date: dto.date,
        channelId: dto.channelId,
        time: slotTime,
        content,
      });
    }

    // New to a whole-campaign sync: the channel posts on every day.
    if (
      sync.mode === 'all' &&
      !syncedSlots.some((s) => s.channelId === dto.channelId)
    ) {
      await this.fillSyncedDays(
        id,
        postingDates(campaign.schedule),
        dto.channelId,
      );
    }

    await db
      .update(campaigns)
      .set({ updatedAt: new Date() })
      .where(eq(campaigns.id, id));

    await this.refreshChannelCache(id);
    return this.assembleCampaign(id);
  }

  /** Merges `patch` into the slot's `content` jsonb (shallow spread over the
   *  existing content, mirroring the mock store's `{ ...existing, ...patch
   *  }`). 404s if the slot doesn't exist. */
  async updateEvent(
    workspaceId: string,
    id: string,
    dto: UpdateEventDto,
    actorId: string,
  ): Promise<CampaignDto> {
    const campaign = await this.postsCampaign(workspaceId, id);

    const [slot] = await db
      .select()
      .from(campaignSlotContent)
      .where(
        and(
          eq(campaignSlotContent.campaignId, id),
          eq(campaignSlotContent.date, dto.date),
          eq(campaignSlotContent.channelId, dto.channelId),
          ...(dto.time ? [eq(campaignSlotContent.time, dto.time)] : []),
        ),
      );

    if (!slot) {
      throw new NotFoundException('Event not found');
    }

    // Load campaign status (raw row) for the launched-edit guard.
    const [camp] = await db
      .select({ status: campaigns.status })
      .from(campaigns)
      .where(eq(campaigns.id, id));
    const campaignStatus = camp?.status ?? 'draft';

    this.assertLaunchedSlotEditable(campaignStatus, slot.slotStatus);

    const patch = Object.fromEntries(
      Object.entries(dto.patch ?? {}).filter(([k]) => !NOT_CONTENT.includes(k)),
    ) as Partial<ChannelDayContentJson>;
    const mergedContent: ChannelDayContentJson = { ...slot.content, ...patch };
    const siblings = await this.findSyncedSiblings(
      campaign,
      slot,
      mergedContent,
      campaignStatus === 'active' ? ['pending', 'scheduled'] : ['pending'],
    );

    // A content edit of a launched, still-scheduled slot re-enqueues new
    // content below: gated by the approval policy. A pure time move (empty
    // patch) is not, as with a post's own re-time.
    if (
      campaignStatus === 'active' &&
      (slot.slotStatus === 'scheduled' ||
        siblings.some((s) => s.slot.slotStatus === 'scheduled')) &&
      Object.keys(dto.patch ?? {}).length > 0
    ) {
      await this.assertMayActivate(workspaceId, actorId);
    }

    // Content-preserving time move. Allowed on draft AND launched campaigns —
    // on a launched, still-scheduled slot the re-materialize block below cancels
    // the enqueued job and re-enqueues at the new time. assertLaunchedSlotEditable
    // (above) has already 409'd a launched published/fired slot, so only
    // scheduled/pending reach here.
    const movingTime = !!dto.newTime && dto.newTime !== slot.time;
    if (movingTime) {
      // Block moving to a time that has already passed — draft & launched alike.
      // Reuse the launch due/past-due split so the boundary is identical.
      const { pastDue } = computeSlotSchedule(
        campaign.schedule,
        [{ date: dto.date, time: dto.newTime! }],
        new Date(),
      );
      if (pastDue.length > 0) {
        throw new ConflictException(
          'This time has already passed — pick a future time.',
        );
      }
      const [clash] = await db
        .select({ id: campaignSlotContent.id })
        .from(campaignSlotContent)
        .where(
          and(
            eq(campaignSlotContent.campaignId, id),
            eq(campaignSlotContent.date, dto.date),
            eq(campaignSlotContent.channelId, dto.channelId),
            eq(campaignSlotContent.time, dto.newTime!),
          ),
        );
      if (clash) {
        throw new ConflictException(
          'A post already exists for this channel at that time on this day.',
        );
      }
    }

    // `patch` is only @IsObject() at the DTO, which says nothing about what is
    // inside it — and templateValues lands in a JSONB column straight from the
    // fill-in table, so its shape is checked here rather than trusted.
    const valuesProblem = checkTemplateValues(dto.patch?.templateValues);
    if (valuesProblem) {
      throw new BadRequestException(valuesProblem.reason);
    }

    // The effective fire time after this update: the new time when moving,
    // otherwise the slot's existing time. Capture it BEFORE the write — the
    // re-materialize block below must re-enqueue at the NEW time, not the old
    // `slot.time` (which, post-write, would otherwise be stale).
    const effectiveTime = movingTime ? dto.newTime! : slot.time;

    await db
      .update(campaignSlotContent)
      .set({
        content: mergedContent,
        ...(movingTime ? { time: dto.newTime! } : {}),
        updatedAt: new Date(),
      })
      .where(eq(campaignSlotContent.id, slot.id));

    // Launched + still-scheduled: the enqueued post is stale — cancel & re-enqueue
    // from the merged content (at the effective time) so the NEW content/time fires.
    if (campaignStatus === 'active' && slot.slotStatus === 'scheduled') {
      const safe = await this.cancelAndClearSlotPost({ jobId: slot.jobId, postId: slot.postId });
      if (!safe) {
        throw new ConflictException(
          'This post just started publishing and can no longer be edited. Reload to see its status.',
        );
      }
      await this.scheduleSlotAgain(
        campaign,
        slot,
        effectiveTime,
        mergedContent,
      );
    }

    await this.writeSiblings(campaign, siblings);

    await db
      .update(campaigns)
      .set({ updatedAt: new Date() })
      .where(eq(campaigns.id, id));

    return this.assembleCampaign(id);
  }

  /**
   * Puts a slot whose post was just cancelled back on the queue with `content`
   * at `time`, or marks it skipped when it can no longer go out.
   */
  private async scheduleSlotAgain(
    campaign: Pick<PostsCampaignDto, 'id' | 'workspaceId' | 'schedule'>,
    slot: Pick<CampaignSlotContent, 'id' | 'date' | 'channelId'>,
    time: string,
    content: ChannelDayContentJson,
  ): Promise<void> {
    const createdById = await this.loadCreatedById(campaign.id);
    const channelMap = await this.resolveSlotChannels([slot.channelId]);
    const platform = channelMap.get(slot.channelId);
    const { due, pastDue } = computeSlotSchedule(
      campaign.schedule,
      [{ date: slot.date, time }],
      new Date(),
    );
    const scheduledAt = due[0]?.scheduledAt;
    const isPastDue = pastDue.length > 0 || !scheduledAt;
    if (!platform || isPastDue) {
      await db
        .update(campaignSlotContent)
        .set({
          slotStatus: 'skipped',
          postId: null,
          jobId: null,
          scheduledAt: null,
          updatedAt: new Date(),
        })
        .where(eq(campaignSlotContent.id, slot.id));
    } else {
      let materialized: { postId: string; jobId: string } | null = null;
      try {
        materialized = await this.publishing.materializeAndEnqueue({
          workspaceId: campaign.workspaceId,
          createdById,
          campaignId: campaign.id,
          date: slot.date,
          channelId: slot.channelId,
          time,
          content,
          platform,
          scheduledAt,
          destination: content.destination,
        });
      } catch (err) {
        // At the plan's scheduling cap: record why the slot did not schedule
        // and carry on, so the reassembled campaign shows it as skipped.
        if (!(err instanceof QueueLimitReachedError)) throw err;
        await db
          .update(campaignSlotContent)
          .set({
            slotStatus: 'skipped',
            lastError: err.message,
            updatedAt: new Date(),
          })
          .where(eq(campaignSlotContent.id, slot.id));
      }

      if (materialized) {
        const { postId, jobId } = materialized;
        await db
          .update(campaignSlotContent)
          .set({ postId, jobId, scheduledAt, slotStatus: 'scheduled', updatedAt: new Date() })
          .where(eq(campaignSlotContent.id, slot.id));
      }
    }
  }

  // ── Sync ─────────────────────────────────────────────────────────────────

  private loadSlots(campaignId: string): Promise<CampaignSlotContent[]> {
    return db
      .select()
      .from(campaignSlotContent)
      .where(eq(campaignSlotContent.campaignId, campaignId));
  }

  /** The other days an edit of `slot` also lands on. */
  private async findSyncedSiblings(
    campaign: PostsCampaignDto,
    slot: CampaignSlotContent,
    next: ChannelDayContentJson,
    openStatuses: string[],
  ) {
    const sync = readSync(campaign.sync);
    if (slotSyncState(sync, slot) !== 'shared') return [];
    return siblingEdits({
      sync,
      slot,
      next,
      slots: await this.loadSlots(campaign.id),
      openStatuses,
    });
  }

  private async writeSiblings(
    campaign: PostsCampaignDto,
    siblings: { slot: CampaignSlotContent; content: ChannelDayContentJson }[],
  ): Promise<void> {
    const isQueued = (s: CampaignSlotContent) => s.slotStatus === 'scheduled';
    await this.writeContents(
      siblings
        .filter((s) => !isQueued(s.slot))
        .map((s) => ({ id: s.slot.id, content: s.content })),
    );
    for (const { slot, content } of siblings.filter((s) => isQueued(s.slot))) {
      // Cancel first: a post that just started going out keeps the text it has.
      if (!(await this.cancelAndClearSlotPost(slot))) continue;
      await this.writeSlotContent(slot.id, content);
      await this.scheduleSlotAgain(campaign, slot, slot.time, content);
    }
  }

  /** One UPDATE per distinct content: a sync writes the same post many times. */
  private async writeContents(
    edits: { id: string; content: ChannelDayContentJson }[],
    writer: Pick<DbType, 'update'> = db,
  ): Promise<void> {
    const groups = this.groupBy(edits, (e) => JSON.stringify(e.content));
    for (const group of groups.values()) {
      await writer
        .update(campaignSlotContent)
        .set({ content: group[0].content, updatedAt: new Date() })
        .where(
          inArray(
            campaignSlotContent.id,
            group.map((e) => e.id),
          ),
        );
    }
  }

  private async insertSlots(
    campaign: Pick<PostsCampaignDto, 'id' | 'schedule'>,
    slots: NewSlot[],
    writer: Pick<DbType, 'insert'> = db,
  ): Promise<void> {
    if (slots.length === 0) return;
    const time = this.resolveDefaultTime(campaign.schedule);
    const dates = [...new Set(slots.map((s) => s.date))];
    await writer
      .insert(campaignDays)
      .values(dates.map((date) => ({ campaignId: campaign.id, date })))
      .onConflictDoNothing();
    // A year on many channels is more values than one statement may carry.
    for (let i = 0; i < slots.length; i += 1000) {
      await writer
        .insert(campaignSlotContent)
        .values(
          slots
            .slice(i, i + 1000)
            .map((s) => ({ ...s, campaignId: campaign.id, time })),
        )
        .onConflictDoNothing();
    }
  }

  /** Gives `dates` the synced posts they do not have yet. Not once launched:
   *  a launched campaign takes no new posts. */
  private async fillSyncedDays(
    id: string,
    dates: string[],
    channelId?: string,
  ): Promise<void> {
    if (dates.length === 0) return;
    const [row] = await db.select().from(campaigns).where(eq(campaigns.id, id));
    if (!row || row.status === 'active') return;
    const sync = readSync(row.sync);
    if (sync.mode === 'off') return;
    const { schedule } = row;
    if (!isPostsSchedule(schedule)) return;
    const slots = await this.loadSlots(id);
    await this.insertSlots(
      { id, schedule },
      missingSlots({
        sync,
        schedule,
        slots,
        dates,
        now: new Date(),
        channelId,
      }),
    );
  }

  /**
   * Turns a sync on, changes it or turns it off. Refuses with 409
   * `CAMPAIGN_SYNC_CONFLICT` and the written days when they already say
   * different things and the caller has not chosen which post to use.
   */
  async setSync(
    workspaceId: string,
    id: string,
    dto: SetSyncDto,
  ): Promise<CampaignDto> {
    const campaign = await this.postsCampaign(workspaceId, id);
    if (campaign.type !== 'bulk') {
      throw new BadRequestException('Only simple campaigns can be synced.');
    }

    await db.transaction(async (tx) => {
      // One change at a time: two would each add the days the other added.
      const [row] = await tx
        .select()
        .from(campaigns)
        .where(eq(campaigns.id, id))
        .for('update');
      if (!row) throw new NotFoundException('Campaign not found');
      if (row.status === 'active' && dto.mode !== 'off') {
        throw new ConflictException(
          'Pause the campaign to change which posts repeat.',
        );
      }

      const slots = await tx
        .select()
        .from(campaignSlotContent)
        .where(eq(campaignSlotContent.campaignId, id));
      const inCampaign = new Set(slots.map((s) => s.channelId));
      const channelIds = [...new Set(dto.channelIds ?? [])].filter((c) =>
        inCampaign.has(c),
      );
      const next: CampaignSyncJson =
        dto.mode === 'all'
          ? { mode: 'all', channelIds: [] }
          : dto.mode === 'channels' && channelIds.length > 0
            ? { mode: 'channels', channelIds }
            : SYNC_OFF;

      const plan = planSync({
        schedule: row.schedule,
        slots,
        current: readSync(row.sync),
        next,
        choice: dto,
        isFilled: (c) => this.isSlotFilled(c),
        now: new Date(),
      });
      if (plan.conflict) {
        throw new ConflictException({
          code: SYNC_CONFLICT_CODE,
          message: 'These days already have different posts.',
          conflict: plan.conflict,
        });
      }

      await this.writeContents(plan.edits, tx);
      await this.insertSlots(campaign, plan.inserts, tx);
      for (const [ids, syncOwn] of [
        [plan.own, true],
        [plan.shared, false],
      ] as const) {
        if (ids.length === 0) continue;
        await tx
          .update(campaignSlotContent)
          .set({ syncOwn, updatedAt: new Date() })
          .where(inArray(campaignSlotContent.id, ids));
      }
      await tx
        .update(campaigns)
        .set({ sync: next, updatedAt: new Date() })
        .where(eq(campaigns.id, id));
    });

    return this.assembleCampaign(id);
  }

  /**
   * Takes one day out of the sync, keeping its post as a starting point, or
   * puts it back, which gives it the post the other days have.
   */
  async setEventOwn(
    workspaceId: string,
    id: string,
    dto: SetEventOwnDto,
    actorId: string,
  ): Promise<CampaignDto> {
    const campaign = await this.postsCampaign(workspaceId, id);
    const sync = readSync(campaign.sync);
    const slot = await this.loadSlotOrThrow(id, dto.date, dto.channelId);
    if (!isChannelSynced(sync, dto.channelId)) {
      throw new BadRequestException('This channel is not synced.');
    }
    this.assertLaunchedSlotEditable(campaign.status, slot.slotStatus);

    if (!dto.own && slot.syncOwn) {
      const slots = await this.loadSlots(id);
      const content = withCampaignPost(
        sync,
        slots,
        syncedContent(sync, slots, dto.channelId) ?? slot.content,
      );
      // Still its own day here, so this edit reaches no other day.
      await this.updateEvent(
        workspaceId,
        id,
        { date: dto.date, channelId: dto.channelId, patch: content },
        actorId,
      );
    }

    await db
      .update(campaignSlotContent)
      .set({ syncOwn: dto.own, updatedAt: new Date() })
      .where(eq(campaignSlotContent.id, slot.id));
    return this.assembleCampaign(id);
  }

  async removeEvent(
    workspaceId: string,
    id: string,
    dto: RemoveEventDto,
  ): Promise<CampaignDto> {
    await this.postsCampaign(workspaceId, id);

    const [slot] = await db
      .select()
      .from(campaignSlotContent)
      .where(
        and(
          eq(campaignSlotContent.campaignId, id),
          eq(campaignSlotContent.date, dto.date),
          eq(campaignSlotContent.channelId, dto.channelId),
          ...(dto.time ? [eq(campaignSlotContent.time, dto.time)] : []),
        ),
      );

    if (slot) {
      // Load campaign status (raw row) for the launched-edit guard.
      const [camp] = await db
        .select({ status: campaigns.status })
        .from(campaigns)
        .where(eq(campaigns.id, id));
      const campaignStatus = camp?.status ?? 'draft';
      this.assertLaunchedSlotEditable(campaignStatus, slot.slotStatus);

      // Launched + still-scheduled: cancel the enqueued job and clear the
      // not-yet-fired post BEFORE deleting the slot row, so we never orphan
      // a BullMQ job (post firing for a slot that no longer exists).
      if (campaignStatus === 'active' && slot.slotStatus === 'scheduled') {
        const safe = await this.cancelAndClearSlotPost({
          jobId: slot.jobId,
          postId: slot.postId,
        });
        if (!safe) {
          throw new ConflictException(
            'This post just started publishing and can no longer be removed.',
          );
        }
      }

      await db.delete(campaignSlotContent).where(eq(campaignSlotContent.id, slot.id));
    }

    await db
      .update(campaigns)
      .set({ updatedAt: new Date() })
      .where(eq(campaigns.id, id));

    await this.refreshChannelCache(id);
    return this.assembleCampaign(id);
  }

  // ── AI mock (Phase 1) ────────────────────────────────────────────────────

  private async loadSlotOrThrow(
    campaignId: string,
    date: string,
    channelId: string,
  ): Promise<CampaignSlotContent> {
    const [slot] = await db
      .select()
      .from(campaignSlotContent)
      .where(
        and(
          eq(campaignSlotContent.campaignId, campaignId),
          eq(campaignSlotContent.date, date),
          eq(campaignSlotContent.channelId, channelId),
        ),
      );

    if (!slot) {
      throw new NotFoundException('Event not found');
    }

    return slot;
  }

  private async writeSlotContent(
    slotId: string,
    content: ChannelDayContentJson,
  ): Promise<void> {
    await db
      .update(campaignSlotContent)
      .set({ content, updatedAt: new Date() })
      .where(eq(campaignSlotContent.id, slotId));
  }

  /** A synced AI draft moves with its other days, as a written one does. */
  private async writeAiContent(
    campaign: PostsCampaignDto,
    slot: CampaignSlotContent,
    content: ChannelDayContentJson,
  ): Promise<void> {
    const siblings = await this.findSyncedSiblings(campaign, slot, content, [
      'pending',
    ]);
    await this.writeSlotContent(slot.id, content);
    await this.writeSiblings(campaign, siblings);
  }

  /**
   * Mock AI generation for one slot: fills a placeholder caption (only if
   * blank — a hand-edited caption is preserved) and sets `mode: 'ai'`.
   * Autopilot (`approvalMode: 'auto'`) campaigns mark it approved (ready to
   * publish); ask-before (`preview`) leaves it `pending_review` so it
   * surfaces in the approval queue. Phase 1: no real LLM call.
   */
  async generateAi(
    workspaceId: string,
    id: string,
    date: string,
    channelId: string,
  ): Promise<CampaignDto> {
    const campaign = await this.postsCampaign(workspaceId, id);
    const slot = await this.loadSlotOrThrow(id, date, channelId);

    const aiConfig = campaign.aiConfig as AiAutopilotConfigJson | null;
    const nextContent: ChannelDayContentJson = {
      ...slot.content,
      mode: 'ai',
      caption:
        slot.content.caption.trim().length > 0
          ? slot.content.caption
          : this.mockAiCaption(date, aiConfig),
      aiSubState: aiConfig?.approvalMode === 'preview' ? 'pending_review' : 'approved',
    };

    await this.writeAiContent(campaign, slot, nextContent);
    await db
      .update(campaigns)
      .set({ updatedAt: new Date() })
      .where(eq(campaigns.id, id));

    return this.assembleCampaign(id);
  }

  /** User approved an AI-generated draft (or hand-edited and saved it) —
   *  marks it ready to publish. */
  async approveAi(
    workspaceId: string,
    id: string,
    date: string,
    channelId: string,
  ): Promise<CampaignDto> {
    const campaign = await this.postsCampaign(workspaceId, id);
    const slot = await this.loadSlotOrThrow(id, date, channelId);

    await this.writeAiContent(campaign, slot, { ...slot.content, aiSubState: 'approved' });
    await db
      .update(campaigns)
      .set({ updatedAt: new Date() })
      .where(eq(campaigns.id, id));

    return this.assembleCampaign(id);
  }

  /** User skipped an AI-generated draft — it won't publish for this slot. */
  async skipAi(
    workspaceId: string,
    id: string,
    date: string,
    channelId: string,
  ): Promise<CampaignDto> {
    const campaign = await this.postsCampaign(workspaceId, id);
    const slot = await this.loadSlotOrThrow(id, date, channelId);

    await this.writeAiContent(campaign, slot, { ...slot.content, aiSubState: 'skipped' });
    await db
      .update(campaigns)
      .set({ updatedAt: new Date() })
      .where(eq(campaigns.id, id));

    return this.assembleCampaign(id);
  }

  // ── Library templates ────────────────────────────────────────────────────

  /**
   * Rejects the patch unless every template id belongs to this workspace.
   *
   * The id is not inert: the builder turns it into a GET for that template and
   * publishes the wording it finds, so an id from another workspace would make
   * the campaign a read-hole into it. Checked by a single `inArray` count
   * rather than per id.
   *
   * Soft-deleted (recycle-bin) templates are allowed on purpose: the
   * media-library endpoint the builder reads the wording from does not filter
   * `isDeleted` either, so rejecting them here would refuse to save an id that
   * the very next request resolves fine — and would make a campaign
   * un-patchable the moment somebody binned its template.
   */
  private async assertTemplatesInWorkspace(
    workspaceId: string,
    templateIds: string[],
  ): Promise<void> {
    const unique = [...new Set(templateIds)];
    if (unique.length === 0) return;

    const rows = await db
      .select({ id: mediaTemplates.id })
      .from(mediaTemplates)
      .where(
        and(
          inArray(mediaTemplates.id, unique),
          eq(mediaTemplates.workspaceId, workspaceId),
        ),
      );

    if (rows.length !== unique.length) {
      const found = new Set(rows.map((r) => r.id));
      const missing = unique.filter((id) => !found.has(id));
      throw new BadRequestException(`Unknown template: ${missing.join(', ')}`);
    }
  }

  // ── Channel cache ────────────────────────────────────────────────────────

  /**
   * Recomputes the campaign's `channelIds`/`platforms` cache columns as the
   * union of `channelId` across its slot rows, resolving each channel's
   * platform via `socialMediaChannels` (unresolved/deleted channels are
   * skipped rather than failing the whole refresh). Called after any op that
   * changes the slot set (`addEvent`/`removeEvent`/`removeDay`).
   */
  private async refreshChannelCache(campaignId: string): Promise<void> {
    const slots = await db
      .select({ channelId: campaignSlotContent.channelId })
      .from(campaignSlotContent)
      .where(eq(campaignSlotContent.campaignId, campaignId));

    const channelIds = this.computeChannelIdUnion(slots);

    let platforms: string[] = [];
    if (channelIds.length > 0) {
      // Slot channelId is the stringified numeric channel id (frontend sends
      // String(dto.id)); coerce back to number to match
      // socialMediaChannels.id (bigserial). Non-numeric ids are skipped.
      const numericIds = channelIds
        .map((cid) => Number(cid))
        .filter((n) => Number.isFinite(n));

      const channelRows = numericIds.length
        ? await db
            .select({ id: socialMediaChannels.id, platform: socialMediaChannels.platform })
            .from(socialMediaChannels)
            .where(inArray(socialMediaChannels.id, numericIds))
        : [];

      platforms = [...new Set(channelRows.map((r) => r.platform))];
    }

    await db
      .update(campaigns)
      .set({ channelIds, platforms })
      .where(eq(campaigns.id, campaignId));
    await this.dropGoneChannelsFromSync(campaignId, channelIds);
  }

  /** A channel removed from every day is no longer synced: adding it again
   *  later must not bring the repeat back unasked. */
  private async dropGoneChannelsFromSync(
    campaignId: string,
    channelIds: string[],
  ): Promise<void> {
    const [row] = await db
      .select()
      .from(campaigns)
      .where(eq(campaigns.id, campaignId));
    const sync = readSync(row?.sync);
    if (sync.mode !== 'channels') return;
    const left = sync.channelIds.filter((c) => channelIds.includes(c));
    if (left.length === sync.channelIds.length) return;
    await db
      .update(campaigns)
      .set({
        sync:
          left.length > 0 ? { mode: 'channels', channelIds: left } : SYNC_OFF,
      })
      .where(eq(campaigns.id, campaignId));
  }

  private groupBy<T, K>(items: T[], keyFn: (item: T) => K): Map<K, T[]> {
    const map = new Map<K, T[]>();
    for (const item of items) {
      const key = keyFn(item);
      const bucket = map.get(key);
      if (bucket) {
        bucket.push(item);
      } else {
        map.set(key, [item]);
      }
    }
    return map;
  }
}
