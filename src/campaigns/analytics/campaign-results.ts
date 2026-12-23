/**
 * How a campaign's posts did, and what the same channels' posts usually do.
 * Pure: the service fetches, these functions count.
 */
import {
  classifyFormat,
  isSettling,
  settlingFrom,
  type InsightFormat,
} from '../../insights/lib/insight-post';
import { isMeasured } from '../../post-performance/engagement-stats';
import type { FollowerRow } from '../../post-performance/followers';
import { addDays, round1, spanDays } from '../../post-performance/period';
import {
  engagementsOf,
  type PublishedPost,
} from '../../post-performance/post-performance';

/** "Your average" reads this many days before the campaign starts. */
export const AVERAGE_LOOKBACK_DAYS = 90;
/** Fewer posts than this reporting a metric and there is no average for it. */
export const MIN_AVERAGE_POSTS = 5;
/** Fewer days than this with a follower change and there is no daily average. */
export const MIN_AVERAGE_FOLLOWER_DAYS = 14;

/** One channel's average before the campaign; null where there is too little. */
export interface ChannelAverage {
  /** Per post. */
  reach: number | null;
  impressions: number | null;
  engagements: number | null;
  /** Engagements ÷ impressions × 100 from the sums, one decimal. */
  engagementRate: number | null;
  /** Net new followers a day. */
  followersPerDay: number | null;
}

/** One published campaign post, keyed to its slot. */
export interface CampaignPostResult {
  date: string;
  time: string;
  channelId: string;
  postId: string;
  publishedAt: string;
  format: InsightFormat;
  permalink: string | null;
  reach: number | null;
  impressions: number | null;
  /** null until the platform has reported any count. */
  engagements: number | null;
  /** One decimal; null without impressions. */
  engagementRate: number | null;
  /** Out in the last 2 whole days: its numbers are still coming in. */
  isSettling: boolean;
}

/** The slot fields the results need. */
export interface ResultSlot {
  date: string;
  time: string;
  channelId: string;
  postId: string | null;
}

function averageOf(values: (number | null)[]): number | null {
  const known = values.filter((v): v is number => v !== null);
  if (known.length < MIN_AVERAGE_POSTS) return null;
  return known.reduce((a, b) => a + b, 0) / known.length;
}

/**
 * A channel's average over the 90 days before `startDate`. The campaign's own
 * posts are left out: a campaign is compared with everything else.
 */
export function channelAverage(
  channelId: number,
  posts: PublishedPost[],
  followers: FollowerRow[],
  startDate: string,
  campaignPostIds: ReadonlySet<string>,
): ChannelAverage {
  const from = addDays(startDate, -AVERAGE_LOOKBACK_DAYS);
  const inLookback = (date: string) => date >= from && date < startDate;
  const mine = posts.filter(
    (p) =>
      p.channelId === channelId &&
      inLookback(p.publishedOn) &&
      !campaignPostIds.has(p.postId) &&
      isMeasured(p),
  );
  const rated = mine.filter((p) => p.impressions !== null);
  const views = rated.reduce((sum, p) => sum + (p.impressions ?? 0), 0);
  const gains = followers
    .filter((r) => r.channelId === channelId && inLookback(r.date))
    .map((r) => r.followersGained)
    .filter((g): g is number => g !== null);

  return {
    reach: averageOf(mine.map((p) => p.reach)),
    impressions: averageOf(mine.map((p) => p.impressions)),
    engagements: averageOf(mine.map(engagementsOf)),
    engagementRate:
      rated.length >= MIN_AVERAGE_POSTS && views > 0
        ? round1(
            (rated.reduce((sum, p) => sum + engagementsOf(p), 0) / views) * 100,
          )
        : null,
    followersPerDay:
      gains.length >= MIN_AVERAGE_FOLLOWER_DAYS
        ? gains.reduce((a, b) => a + b, 0) / gains.length
        : null,
  };
}

/** Each slot whose post is out, with that post's latest numbers. */
export function campaignPostResults(
  slots: ResultSlot[],
  published: PublishedPost[],
  platformOf: ReadonlyMap<number, string>,
  now: Date,
): CampaignPostResult[] {
  const byPost = new Map(
    published.map((p) => [`${p.postId}|${p.channelId}`, p]),
  );
  return slots.flatMap((slot) => {
    const p = byPost.get(`${slot.postId}|${slot.channelId}`);
    if (!p) return [];
    const engagements = isMeasured(p) ? engagementsOf(p) : null;
    return [
      {
        date: slot.date,
        time: slot.time,
        channelId: slot.channelId,
        postId: p.postId,
        publishedAt: p.publishedAt,
        format: classifyFormat(p, platformOf.get(p.channelId) ?? ''),
        permalink: p.permalink,
        reach: p.reach,
        impressions: p.impressions,
        engagements,
        engagementRate:
          engagements !== null && p.impressions
            ? round1((engagements / p.impressions) * 100)
            : null,
        isSettling: isSettling(p, now),
      },
    ];
  });
}

/** What a campaign card shows. */
export interface CampaignSummary {
  campaignId: string;
  reach: number | null;
  /** Against the channels' average, one decimal; null when not comparable. */
  reachDeltaPct: number | null;
  engagementRate: number | null;
  followersGained: number | null;
}

/**
 * A campaign's totals. The change compares only posts that have settled and
 * whose channel has an average, each with its own channel's: a post an hour
 * old is not "90% below your average".
 */
export function summarize(
  campaignId: string,
  results: CampaignPostResult[],
  averages: ReadonlyMap<string, ChannelAverage>,
  followersGained: number | null,
): CampaignSummary {
  let reach: number | null = null;
  let compared = 0;
  let expected = 0;
  let views = 0;
  let rated = 0;
  for (const r of results) {
    if (r.reach !== null) {
      reach = (reach ?? 0) + r.reach;
      const usual = averages.get(r.channelId)?.reach ?? null;
      if (usual !== null && !r.isSettling) {
        compared += r.reach;
        expected += usual;
      }
    }
    if (r.impressions !== null) {
      views += r.impressions;
      rated += r.engagements ?? 0;
    }
  }
  return {
    campaignId,
    reach,
    reachDeltaPct:
      expected > 0 ? round1(((compared - expected) / expected) * 100) : null,
    engagementRate: views > 0 ? round1((rated / views) * 100) : null,
    followersGained,
  };
}

/** The campaign's days up to today, or null before it starts. */
export function daysSoFar(
  startDate: string,
  endDate: string | null,
  today: string,
): { from: string; to: string; days: number } | null {
  if (today < startDate) return null;
  const to = endDate !== null && endDate < today ? endDate : today;
  return { from: startDate, to, days: spanDays(startDate, to) };
}

export { settlingFrom };
