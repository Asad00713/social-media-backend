import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq, inArray, isNotNull, notInArray } from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import {
  campaigns,
  campaignSlotContent,
  isPostsSchedule,
  type PostsScheduleJson,
} from '../../drizzle/schema/campaigns.schema';
import { channelSyncState } from '../../drizzle/schema/channel-sync-state.schema';
import { users } from '../../drizzle/schema/users.schema';
import {
  InsightsChannelsRepository,
  type SocialChannel,
} from '../../insights/insights-channels.repository';
import {
  freshnessOf,
  type ChannelFreshness,
} from '../../insights/lib/freshness';
import { zonedClock } from '../../planner/lib/workspace-time';
import {
  followersGainedOf,
  type FollowerRow,
} from '../../post-performance/followers';
import { addDays, isoDate, utcToday } from '../../post-performance/period';
import type { PublishedPost } from '../../post-performance/post-performance';
import { PostPerformanceRepository } from '../../post-performance/post-performance.repository';
import {
  AVERAGE_LOOKBACK_DAYS,
  campaignPostResults,
  channelAverage,
  daysSoFar,
  settlingFrom,
  summarize,
  type CampaignPostResult,
  type CampaignSummary,
  type ChannelAverage,
  type ResultSlot,
} from './campaign-results';

/**
 * A card's change needs the 90 days before its campaign. Campaigns that
 * started longer ago than this show their totals without one, so the list
 * never reads years of posts.
 */
export const SUMMARY_COMPARE_DAYS = 180;

export interface CampaignAnalyticsChannel extends Pick<
  ChannelFreshness,
  | 'lastSyncedAt'
  | 'failing'
  | 'reportsReach'
  | 'reportsViews'
  | 'reportsFollowers'
> {
  channelId: string;
  platform: string;
  accountName: string;
  connectionStatus: string;
  average: ChannelAverage;
}

export interface CampaignAnalyticsDto {
  campaignId: string;
  /** Today in the campaign's own zone, `yyyy-MM-dd`. */
  today: string;
  /** Posts out on or after this UTC day still have numbers coming in. */
  settlingFrom: string;
  createdBy: {
    name: string | null;
    avatarUrl: string | null;
    avatarColor: string | null;
  } | null;
  /** The channels the campaign has slots on. */
  channels: CampaignAnalyticsChannel[];
  /** Posts that are out. Slot status and content come with the campaign. */
  posts: CampaignPostResult[];
  /** Net new followers per channel per day, from the start to today. */
  followers: { channelId: string; date: string; gained: number }[];
}

const endOf = (schedule: PostsScheduleJson): string | null =>
  schedule.type === 'evergreen' ? null : schedule.endDate;

@Injectable()
export class CampaignAnalyticsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly postPerformance: PostPerformanceRepository,
    private readonly channels: InsightsChannelsRepository,
  ) {}

  /** One campaign's results. Evergreen campaigns have no days: their lists are empty. */
  async forCampaign(
    workspaceId: string,
    campaignId: string,
    now = new Date(),
  ): Promise<CampaignAnalyticsDto> {
    const [row] = await this.db
      .select({
        schedule: campaigns.schedule,
        creatorName: users.name,
        creatorAvatarUrl: users.avatarUrl,
        creatorAvatarColor: users.avatarColor,
        creatorId: users.id,
      })
      .from(campaigns)
      .leftJoin(users, eq(users.id, campaigns.createdById))
      .where(
        and(
          eq(campaigns.id, campaignId),
          eq(campaigns.workspaceId, workspaceId),
        ),
      );
    // A WhatsApp campaign has its own report.
    if (!row || !isPostsSchedule(row.schedule)) {
      throw new NotFoundException('Campaign not found');
    }

    const [slots, social] = await Promise.all([
      this.db
        .select({
          date: campaignSlotContent.date,
          time: campaignSlotContent.time,
          channelId: campaignSlotContent.channelId,
          postId: campaignSlotContent.postId,
        })
        .from(campaignSlotContent)
        .where(eq(campaignSlotContent.campaignId, campaignId)),
      this.channels.socialChannels(workspaceId),
    ]);

    const schedule = row.schedule;
    const used = new Set(slots.map((s) => s.channelId));
    const mine = social.filter((c) => used.has(String(c.id)));
    const ids = mine.map((c) => c.id);
    const today = zonedClock(now, schedule.timezone).date;
    const span = daysSoFar(schedule.startDate, endOf(schedule), today);
    const lookback = addDays(schedule.startDate, -AVERAGE_LOOKBACK_DAYS);
    const postIds = postIdsOf(slots);

    const [published, before, followers, syncRows] = await Promise.all([
      this.postPerformance.publishedPostsByIds(workspaceId, postIds),
      this.postPerformance.publishedPosts(
        workspaceId,
        ids,
        lookback,
        schedule.startDate,
      ),
      this.channels.followerRows(
        ids,
        lookback,
        addDays(span?.to ?? schedule.startDate, 1),
      ),
      this.syncRows(ids),
    ]);

    const freshness = new Map(
      freshnessOf(mine, syncRows, now).map((f) => [f.channelId, f]),
    );
    const own = new Set(postIds);
    return {
      campaignId,
      today,
      settlingFrom: settlingFrom(now),
      createdBy: row.creatorId
        ? {
            name: row.creatorName,
            avatarUrl: row.creatorAvatarUrl,
            avatarColor: row.creatorAvatarColor,
          }
        : null,
      channels: mine.map((c) => {
        const f = freshness.get(c.id)!;
        return {
          channelId: String(c.id),
          platform: c.platform,
          accountName: c.accountName,
          connectionStatus: c.connectionStatus,
          lastSyncedAt: f.lastSyncedAt,
          failing: f.failing,
          reportsReach: f.reportsReach,
          reportsViews: f.reportsViews,
          reportsFollowers: f.reportsFollowers,
          average: channelAverage(
            c.id,
            before,
            followers,
            schedule.startDate,
            own,
          ),
        };
      }),
      posts: campaignPostResults(slots, published, platformsOf(social), now),
      followers: span
        ? followers.flatMap((r) =>
            r.followersGained !== null && r.date >= span.from
              ? [
                  {
                    channelId: String(r.channelId),
                    date: r.date,
                    gained: r.followersGained,
                  },
                ]
              : [],
          )
        : [],
    };
  }

  /** Every campaign in the workspace that has published something. */
  async summaries(
    workspaceId: string,
    now = new Date(),
  ): Promise<CampaignSummary[]> {
    const rows = await this.db
      .select({
        campaignId: campaigns.id,
        schedule: campaigns.schedule,
        date: campaignSlotContent.date,
        time: campaignSlotContent.time,
        channelId: campaignSlotContent.channelId,
        postId: campaignSlotContent.postId,
      })
      .from(campaignSlotContent)
      .innerJoin(campaigns, eq(campaigns.id, campaignSlotContent.campaignId))
      .where(
        and(
          eq(campaigns.workspaceId, workspaceId),
          notInArray(campaigns.type, ['evergreen', 'whatsapp']),
          eq(campaignSlotContent.slotStatus, 'published'),
          isNotNull(campaignSlotContent.postId),
        ),
      );
    if (!rows.length) return [];

    const byCampaign = new Map<
      string,
      { schedule: PostsScheduleJson; slots: ResultSlot[] }
    >();
    for (const r of rows) {
      if (!isPostsSchedule(r.schedule)) continue;
      const entry = byCampaign.get(r.campaignId) ?? {
        schedule: r.schedule,
        slots: [],
      };
      entry.slots.push(r);
      byCampaign.set(r.campaignId, entry);
    }

    const social = await this.channels.socialChannels(workspaceId);
    const used = new Set(rows.map((r) => r.channelId));
    const ids = social.filter((c) => used.has(String(c.id))).map((c) => c.id);
    const tomorrow = addDays(isoDate(utcToday(now)), 1);
    const comparableFrom = addDays(isoDate(now), -SUMMARY_COMPARE_DAYS);
    const starts = [...byCampaign.values()].map((c) => c.schedule.startDate);
    const comparable = starts.filter((s) => s >= comparableFrom).sort();
    const firstStart = [...starts].sort()[0];

    const [published, before, followers] = await Promise.all([
      this.postPerformance.publishedPostsByIds(workspaceId, postIdsOf(rows)),
      comparable.length
        ? this.postPerformance.publishedPosts(
            workspaceId,
            ids,
            addDays(comparable[0], -AVERAGE_LOOKBACK_DAYS),
            comparable[comparable.length - 1],
          )
        : Promise.resolve<PublishedPost[]>([]),
      this.channels.followerRows(ids, firstStart, tomorrow),
    ]);

    const platforms = platformsOf(social);
    return [...byCampaign].map(([campaignId, { schedule, slots }]) => {
      const own = new Set(postIdsOf(slots));
      const channelIds = [...new Set(slots.map((s) => s.channelId))];
      const isComparable = schedule.startDate >= comparableFrom;
      const averages = new Map(
        isComparable
          ? channelIds.map((id) => [
              id,
              channelAverage(Number(id), before, [], schedule.startDate, own),
            ])
          : [],
      );
      return summarize(
        campaignId,
        campaignPostResults(slots, published, platforms, now),
        averages,
        this.gainedIn(schedule, channelIds, followers, now),
      );
    });
  }

  private gainedIn(
    schedule: PostsScheduleJson,
    channelIds: string[],
    followers: FollowerRow[],
    now: Date,
  ): number | null {
    const span = daysSoFar(
      schedule.startDate,
      endOf(schedule),
      zonedClock(now, schedule.timezone).date,
    );
    if (!span) return null;
    return followersGainedOf(
      followers.filter(
        (r) =>
          channelIds.includes(String(r.channelId)) &&
          r.date >= span.from &&
          r.date <= span.to,
      ),
    );
  }

  private async syncRows(channelIds: number[]) {
    if (!channelIds.length) return [];
    return this.db
      .select({
        channelId: channelSyncState.channelId,
        lastProfileSyncAt: channelSyncState.lastProfileSyncAt,
        lastPostsSyncAt: channelSyncState.lastPostsSyncAt,
        consecutiveFailures: channelSyncState.consecutiveFailures,
        pausedUntil: channelSyncState.pausedUntil,
        initialBackfillStatus: channelSyncState.initialBackfillStatus,
      })
      .from(channelSyncState)
      .where(inArray(channelSyncState.channelId, channelIds));
  }
}

function postIdsOf(slots: { postId: string | null }[]): string[] {
  return slots.flatMap((s) => (s.postId ? [s.postId] : []));
}

function platformsOf(channels: SocialChannel[]): Map<number, string> {
  return new Map(channels.map((c) => [c.id, c.platform]));
}
