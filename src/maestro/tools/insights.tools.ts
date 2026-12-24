import { z } from 'zod';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { InsightsService } from '../../insights/insights.service';
import type { AudienceService } from '../../insights/audience/audience.service';
import type { InsightPost } from '../../insights/lib/insight-post';
import { POST_FORMATS } from '../../insights/lib/insight-post';
import {
  COMPARE_MODES,
  SORT_KEYS,
  clampHistory,
  parseTableQuery,
  periodOf,
  type CompareMode,
  type ResolvedPeriod,
} from '../../insights/lib/query';
import { PERIOD_DAYS } from '../../post-performance/period';
import type { ToolPolicy } from './tool-policy';
import {
  THREADS_WITHHELD_NOTE,
  isThreadsOrUnknown,
  withoutThreadsAnalytics,
} from './threads-filter';
import { withReferences, type EntityReference } from './references';

/**
 * Insights by chat: the same numbers the Insights screen shows, read through
 * the same services and the same plan history depth as the REST routes.
 *
 * ## Threads never reaches the model
 *
 * Every read is SCOPED before it runs: the workspace's social channels are
 * resolved first, Threads and unknown-platform channels are dropped, and the
 * service is called with the explicit list of what is left. So the aggregates
 * (KPIs, totals, the brief, best times) are computed without Threads at all —
 * filtering rows afterwards could not take Threads out of a sum.
 *
 * Every row that comes back is then passed through `withoutThreadsAnalytics`
 * a second time, by its channel's platform, as defence in depth: a row whose
 * channel is not in the scoped map is treated as Threads and dropped.
 *
 * When nothing is left to read (only Threads connected, or the user asked for
 * a Threads channel), the service is NOT called: an empty `channels` param
 * means "every channel" to the services, Threads included.
 */

/** The channel list the scope is built from: InsightsChannelsRepository. */
export interface InsightsChannelSource {
  socialChannels(workspaceId: string): Promise<
    {
      id: number;
      platform: string;
      accountName: string;
    }[]
  >;
}

export interface InsightsToolDeps {
  insights: Pick<
    InsightsService,
    'overview' | 'posts' | 'postDetail' | 'signals'
  >;
  audience: Pick<AudienceService, 'growth' | 'channels'>;
  channels: InsightsChannelSource;
  /** The plan's history depth: SubscriptionLookupService. */
  plan: { getInsightsHistoryDays(workspaceId: string): Promise<number> };
}

export const INSIGHTS_VIEWS = [
  'overview',
  'posts',
  'post',
  'signals',
  'audience',
] as const;
export type InsightsView = (typeof INSIGHTS_VIEWS)[number];

/** Same access as every Insights route: `analytics:view`, no plan gate on reads. */
export const INSIGHTS_POLICY: ToolPolicy = {
  access: 'analytics:view',
  risk: 'R0',
};

const DAY_VALUES = PERIOD_DAYS.map(String) as [string, ...string[]];
const MAX_CAPTION = 600;

interface Scope {
  /** Channel ids to read, Threads and unknown platforms already removed. */
  ids: number[];
  platformById: Map<number, string>;
  nameById: Map<number, string>;
  /** Threads / unknown-platform channels left out of the read. */
  excludedChannels: number;
}

/** A row's channel platform, or undefined (= treated as Threads) when unknown. */
function platformOfRow(scope: Scope, channelId: unknown): string | undefined {
  return typeof channelId === 'number'
    ? scope.platformById.get(channelId)
    : undefined;
}

/** Drop Threads rows by their channel and count them into `withheld`. */
function keep<T extends { channelId: number }>(
  scope: Scope,
  rows: readonly T[] | null | undefined,
  counter: { withheld: number },
): T[] {
  const r = withoutThreadsAnalytics(rows ?? [], (row) =>
    platformOfRow(scope, row.channelId),
  );
  counter.withheld += r.withheld;
  return r.rows;
}

function caption(text: string | null | undefined): string {
  const t = text ?? '';
  return t.length > MAX_CAPTION ? `${t.slice(0, MAX_CAPTION)}…` : t;
}

function postRow(scope: Scope, p: InsightPost) {
  return {
    postId: p.postId,
    channelId: p.channelId,
    platform: scope.platformById.get(p.channelId) ?? null,
    channel: scope.nameById.get(p.channelId) ?? null,
    publishedAt: p.publishedAt,
    title: p.title,
    format: p.format,
    impressions: p.impressions,
    reach: p.reach,
    likes: p.likes,
    comments: p.comments,
    shares: p.shares,
    engagements: p.engagements,
    engagementRate: p.engagementRate,
    usualMultiplier: p.usualMultiplier,
    isSettling: p.isSettling,
    permalink: p.permalink,
  };
}

function postRef(
  scope: Scope,
  p: { postId: string; channelId: number; title: string },
): EntityReference {
  return {
    kind: 'post',
    id: p.postId,
    label: p.title || 'Untitled post',
    platform: scope.platformById.get(p.channelId),
  };
}

/** Optional numeric ids from the model, integers only. */
function idsArg(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids = value.filter(
    (v): v is number => typeof v === 'number' && Number.isInteger(v),
  );
  return ids.length ? ids : undefined;
}

function strArg(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function createInsightsTools(
  deps: InsightsToolDeps,
): AgentToolDefinition[] {
  async function scopeOf(
    ctx: ToolContext,
    requested: number[] | undefined,
  ): Promise<Scope> {
    const social = await deps.channels.socialChannels(ctx.workspaceId);
    const { rows: kept, withheld } = withoutThreadsAnalytics(
      social,
      (c) => c.platform,
    );
    const want = requested ? new Set(requested) : null;
    const ids = kept.map((c) => c.id).filter((id) => !want || want.has(id));
    return {
      ids,
      platformById: new Map(kept.map((c) => [c.id, c.platform])),
      nameById: new Map(kept.map((c) => [c.id, c.accountName])),
      excludedChannels: withheld,
    };
  }

  /** The window asked for, shortened to the plan's history like the routes. */
  async function periodFor(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<{ period: ResolvedPeriod; limitedTo: number | null }> {
    const historyDays = await deps.plan.getInsightsHistoryDays(ctx.workspaceId);
    const days =
      typeof args.days === 'number' || typeof args.days === 'string'
        ? String(args.days)
        : undefined;
    const { limitedTo, ...period } = clampHistory(
      periodOf(days, strArg(args.from), strArg(args.to)),
      historyDays,
    );
    return { period, limitedTo };
  }

  function nothingToRead(scope: Scope, requested: number[] | undefined) {
    return {
      found: false,
      message:
        requested && requested.length
          ? 'None of those channels can be read here. Threads analytics are not shared with Maestro; the user can see them on the Insights page.'
          : 'This workspace has no channel Maestro can read Insights for. Threads analytics are not shared with Maestro; the user can see them on the Insights page.',
      threadsChannelsExcluded: scope.excludedChannels,
    };
  }

  function withheldNote(scope: Scope, counter: { withheld: number }) {
    const any = scope.excludedChannels > 0 || counter.withheld > 0;
    return {
      threadsChannelsExcluded: scope.excludedChannels,
      rowsWithheld: counter.withheld,
      note: any ? THREADS_WITHHELD_NOTE : null,
    };
  }

  async function overview(args: Record<string, unknown>, ctx: ToolContext) {
    const requested = idsArg(args.channelIds);
    const scope = await scopeOf(ctx, requested);
    if (!scope.ids.length) return nothingToRead(scope, requested);
    const { period, limitedTo } = await periodFor(ctx, args);
    const compare = (
      COMPARE_MODES.includes(args.compare as CompareMode)
        ? args.compare
        : 'usual'
    ) as CompareMode;
    const dto = await deps.insights.overview(
      ctx.workspaceId,
      period,
      scope.ids.join(','),
      'UTC',
      compare,
    );
    const counter = { withheld: 0 };
    const channels = keep(scope, dto.channels, counter).map((c) => ({
      channelId: c.channelId,
      platform: scope.platformById.get(c.channelId) ?? null,
      channel: scope.nameById.get(c.channelId) ?? null,
      postsPublished: c.postsPublished,
      impressions: c.impressions,
      reach: c.reach,
      engagements: c.engagements,
      engagementRate: c.engagementRate,
      followers: c.followers,
      followersGained: c.followersGained,
      previous: c.previous,
    }));
    const top = {
      impressions: keep(scope, dto.top?.impressions, counter),
      engagements: keep(scope, dto.top?.engagements, counter),
      comments: keep(scope, dto.top?.comments, counter),
    };
    const above = keep(scope, dto.standout?.above, counter);
    const below = keep(scope, dto.standout?.below, counter);
    const freshness = keep(scope, dto.freshness, counter).map((f) => ({
      channelId: f.channelId,
      lastSyncedAt: f.lastSyncedAt,
      failing: f.failing,
      backfill: f.backfill,
    }));

    // The brief is one sentence built from segments: dropping a segment would
    // break the sentence, so a brief naming any withheld channel is dropped
    // whole.
    let brief: string | null = null;
    if (dto.brief?.status === 'ready') {
      const named = [...dto.brief.segments, ...dto.brief.sources].filter(
        (s) => 'channelId' in s,
      ) as { channelId: number }[];
      const clean = named.every(
        (s) => !isThreadsOrUnknown(platformOfRow(scope, s.channelId)),
      );
      if (clean) brief = dto.brief.segments.map((s) => s.text).join('');
      else counter.withheld += 1;
    } else if (dto.brief?.status === 'not_enough') {
      brief = dto.brief.text;
    }

    const allTop = [...top.impressions, ...top.engagements, ...top.comments];
    return withReferences(
      {
        view: 'overview',
        window: { from: dto.window.from, to: dto.window.to },
        days: dto.days,
        historyLimitedTo: limitedTo,
        compare: dto.compare,
        timezone: dto.timezone,
        firstRun: dto.firstRun,
        stillCollectingFrom: dto.stillCollectingFrom,
        kpis: dto.kpis,
        channels,
        top: {
          impressions: top.impressions.map((p) => postRow(scope, p)),
          engagements: top.engagements.map((p) => postRow(scope, p)),
          comments: top.comments.map((p) => postRow(scope, p)),
        },
        standout: {
          above: above.map((p) => postRow(scope, p)),
          below: below.map((p) => postRow(scope, p)),
        },
        formats: dto.formats,
        brief,
        freshness,
        ...withheldNote(scope, counter),
      },
      allTop.map((p) => postRef(scope, p)),
    );
  }

  async function posts(args: Record<string, unknown>, ctx: ToolContext) {
    const requested = idsArg(args.channelIds);
    const scope = await scopeOf(ctx, requested);
    if (!scope.ids.length) return nothingToRead(scope, requested);
    const { period, limitedTo } = await periodFor(ctx, args);
    const table = parseTableQuery({
      format: strArg(args.format),
      sort: strArg(args.sort),
      order: strArg(args.order),
      limit: typeof args.limit === 'number' ? String(args.limit) : undefined,
      offset: typeof args.offset === 'number' ? String(args.offset) : undefined,
    });
    const dto = await deps.insights.posts(
      ctx.workspaceId,
      period,
      scope.ids.join(','),
      table,
    );
    const counter = { withheld: 0 };
    const rows = keep(scope, dto.rows, counter);
    return withReferences(
      {
        view: 'posts',
        historyLimitedTo: limitedTo,
        total: dto.total,
        formatCounts: dto.formatCounts,
        hasMore: dto.hasMore,
        rows: rows.map((p) => postRow(scope, p)),
        ...withheldNote(scope, counter),
      },
      rows.map((p) => postRef(scope, p)),
    );
  }

  async function post(args: Record<string, unknown>, ctx: ToolContext) {
    const postId = strArg(args.postId);
    const channelId =
      typeof args.channelId === 'number' ? args.channelId : undefined;
    if (!postId || channelId === undefined) {
      return {
        found: false,
        message:
          'view "post" needs postId and channelId (from the overview or posts view).',
      };
    }
    const scope = await scopeOf(ctx, [channelId]);
    // Threads, unknown, or not this workspace's channel: never read.
    if (!scope.ids.includes(channelId))
      return nothingToRead(scope, [channelId]);
    const dto = await deps.insights.postDetail(
      ctx.workspaceId,
      postId,
      channelId,
    );
    return withReferences(
      {
        view: 'post',
        post: {
          ...postRow(scope, dto.post),
          caption: caption(dto.post.fullContent),
        },
        rank: dto.rank,
        tiles: dto.tiles,
        verdict: dto.verdict,
        reasons: dto.reasons,
        first48Hours: {
          metric: dto.timeline.metric,
          status: dto.timeline.status,
          hours: dto.timeline.hours,
          values: dto.timeline.values,
          usual: dto.timeline.usual,
        },
      },
      [postRef(scope, dto.post)],
    );
  }

  async function signals(args: Record<string, unknown>, ctx: ToolContext) {
    const requested = idsArg(args.channelIds);
    const scope = await scopeOf(ctx, requested);
    if (!scope.ids.length) return nothingToRead(scope, requested);
    // The route reads a fixed 90 days with no plan clamp; so does this.
    const dto = await deps.insights.signals(
      ctx.workspaceId,
      ctx.userId,
      scope.ids.join(','),
    );
    const counter = { withheld: 0 };
    const nextSteps = dto.nextSteps.filter((s) => {
      if (!('channelId' in s)) return true;
      const drop = isThreadsOrUnknown(platformOfRow(scope, s.channelId));
      if (drop) counter.withheld += 1;
      return !drop;
    });
    return {
      view: 'signals',
      timezone: dto.timezone,
      measuredPosts: dto.measuredPosts,
      minPosts: dto.minPosts,
      bestTime: {
        byEngagement: dto.bestTimes.engagement.best,
        byReach: dto.bestTimes.reach.available
          ? dto.bestTimes.reach.best
          : null,
        slotHours: 3,
        weekdayZeroIs: 'Monday',
        nextFreeSlot: dto.bestTimes.useSlot,
      },
      whatWorks: dto.whatWorks,
      nextSteps: nextSteps.map((s) => ({
        id: s.id,
        rule: s.rule,
        title: s.title,
        body: s.body,
        why: s.why,
        ...('channelId' in s ? { channelId: s.channelId } : {}),
        ...('postId' in s ? { postId: s.postId } : {}),
      })),
      ...withheldNote(scope, counter),
    };
  }

  async function audience(args: Record<string, unknown>, ctx: ToolContext) {
    const requested = idsArg(args.channelIds);
    const scope = await scopeOf(ctx, requested);
    if (!scope.ids.length) return nothingToRead(scope, requested);
    const { period, limitedTo } = await periodFor(ctx, args);
    const csv = scope.ids.join(',');
    const [growth, where] = await Promise.all([
      deps.audience.growth(ctx.workspaceId, period, csv),
      deps.audience.channels(ctx.workspaceId, period, csv),
    ]);
    const counter = { withheld: 0 };
    // These rows carry their own platform: filter on it AND on the scope.
    const byOwnPlatform = <T extends { channelId: number; platform: string }>(
      rows: readonly T[],
    ): T[] => {
      const own = withoutThreadsAnalytics(rows, (r) => r.platform);
      counter.withheld += own.withheld;
      return keep(scope, own.rows, counter);
    };
    return {
      view: 'audience',
      window: growth.window,
      historyLimitedTo: limitedTo,
      total: { current: growth.total.current, change: growth.total.change },
      growth: byOwnPlatform(growth.channels).map((c) => ({
        channelId: c.channelId,
        platform: c.platform,
        channel: c.name,
        current: c.current,
        change: c.change,
      })),
      demographics: byOwnPlatform(where.channels).map((c) => ({
        channelId: c.channelId,
        platform: c.platform,
        channel: c.name,
        followerCount: c.followerCount,
        status: c.status,
        measure: c.measure,
        countries: c.countries,
        cities: c.cities,
        ages: c.ages,
        genders: c.genders,
      })),
      ...withheldNote(scope, counter),
    };
  }

  return [
    {
      name: 'get_insights',
      description:
        "Read the workspace's Insights (analytics), exactly as the Insights page shows them. " +
        'Use for "how did we do last month", "top posts", "best time to post", "follower growth", "how did this post do". ' +
        'Views: overview (KPIs, per-channel breakdown, top and standout posts, brief), ' +
        'posts (the All content table: sort, format filter, paging), ' +
        'post (one post on one channel: needs postId + channelId), ' +
        'signals (best time, what works, next steps — last 90 days), ' +
        'audience (follower growth and demographics). ' +
        'Read-only. The plan may shorten how far back it reads (historyLimitedTo). ' +
        'Threads analytics are never included; say so if asked about Threads.',
      inputSchema: {
        view: z.enum(INSIGHTS_VIEWS).describe('Which Insights view to read.'),
        days: z
          .enum(DAY_VALUES)
          .optional()
          .describe('Preset window in days. Default 30. Not with from/to.'),
        from: z
          .string()
          .optional()
          .describe('Custom range start, YYYY-MM-DD (with to; max 90 days).'),
        to: z
          .string()
          .optional()
          .describe('Custom range end, YYYY-MM-DD, yesterday or earlier.'),
        channelIds: z
          .array(z.number().int())
          .optional()
          .describe(
            'Only these channels (ids from list_channels). Default all.',
          ),
        compare: z
          .enum(COMPARE_MODES)
          .optional()
          .describe(
            'overview only: what the KPIs compare against. Default usual.',
          ),
        format: z.enum(['all', ...POST_FORMATS] as const).optional(),
        sort: z.enum(SORT_KEYS).optional().describe('posts view sort key.'),
        order: z.enum(['desc', 'asc']).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
        postId: z.string().optional().describe('post view: the post id.'),
        channelId: z
          .number()
          .int()
          .optional()
          .describe('post view: the channel the post went out on.'),
      },
      policy: INSIGHTS_POLICY,
      handler: async (args, ctx) => {
        switch (args.view as InsightsView) {
          case 'overview':
            return overview(args, ctx);
          case 'posts':
            return posts(args, ctx);
          case 'post':
            return post(args, ctx);
          case 'signals':
            return signals(args, ctx);
          case 'audience':
            return audience(args, ctx);
          default:
            return {
              found: false,
              message: `view must be one of ${INSIGHTS_VIEWS.join(', ')}.`,
            };
        }
      },
    },
  ];
}
