import { z } from 'zod';
import type { AgentToolDefinition } from '../maestro.types';
import type { ToolPolicy } from './tool-policy';
import { isThreadsOrUnknown, THREADS_WITHHELD_NOTE } from './threads-filter';
import { withReferences, type EntityReference } from './references';
import type {
  HomePulseDto,
  HomeSummaryDto,
  Pulse,
} from '../../home/dto/home-summary.dto';
import type { WeekOptions } from '../../home/home.service';
import { PULSE_RANGES, type PulseRange } from '../../home/lib/home-summary';
import type {
  FirstWeekDraft,
  FirstWeekState,
} from '../../first-week/first-week.types';

/**
 * What the Home page shows, read from the same services the Home and
 * first-week routes call, plus the workspace's AI credit balance.
 *
 * All three are R0 and need `analytics:view` — the capability of
 * GET home/…/summary, GET …/first-week and GET ai/workspaces/…/usage.
 *
 * ## Threads
 *
 * Home's pulse sums impressions, engagements and follower growth across every
 * social channel, so a Threads channel's platform numbers would ride inside
 * the totals. The summary is therefore computed WITHOUT Threads channels (and
 * channels of an unknown platform) via HomeService's `channelFilter`, and the
 * result says so when that changed the scope. A first-week brand learned
 * from Threads posts is withheld the same way.
 */

export interface HomeToolDeps {
  home: {
    getSummary(
      workspaceId: string,
      now?: Date,
      options?: WeekOptions,
    ): Promise<HomeSummaryDto>;
    getPulse(
      workspaceId: string,
      days: PulseRange,
      now?: Date,
      options?: Pick<WeekOptions, 'channelFilter'>,
    ): Promise<HomePulseDto>;
  };
  firstWeek: {
    getState(workspaceId: string, now?: Date): Promise<FirstWeekState>;
  };
  aiUsage: {
    getWorkspaceAiUsage(workspaceId: string): Promise<{
      used: number;
      limit: number;
      extraPurchased: number;
      remaining: number;
      resetsAt: Date | null;
    }>;
    getRecentUsageLogs(
      workspaceId: string,
      limit?: number,
    ): Promise<
      Array<{
        operation: string;
        tokensUsed: number;
        createdAt: Date | null;
        success: boolean | null;
        user?: { name: string | null } | null;
      }>
    >;
  };
}

export const HOME_POLICY: ToolPolicy = { access: 'analytics:view', risk: 'R0' };

/** Keeps a channel only when its platform is a known, non-Threads one. */
export const notThreads = (platform: string): boolean =>
  !isThreadsOrUnknown(platform);

const THREADS_SCOPE_NOTE =
  'Numbers exclude Threads channels: Threads analytics are not shared with Maestro. The user can see them on the Home page.';

function pulseView(p: Pulse) {
  return {
    postsPublished: p.postsPublished,
    impressions: p.impressions,
    engagements: p.engagements,
    followersGained: p.followersGained,
  };
}

function draftChip(d: FirstWeekDraft): EntityReference {
  return {
    kind: 'draft',
    id: d.id,
    label: d.caption.slice(0, 60) || `First-week post ${d.slot + 1}`,
    status: d.status,
  };
}

export function createHomeTools(deps: HomeToolDeps): AgentToolDefinition[] {
  return [
    {
      name: 'get_home',
      description:
        "What the Home page shows: this week's posts against the weekly goal, the posting " +
        'streak, and performance (posts published, impressions, engagements, followers gained) ' +
        'against the period before, per channel follower growth. Use for "how are we doing", ' +
        '"am I on track this week". Optional `days` (7, 30 or 90) adds a longer trend. ' +
        'Read-only. Threads numbers are never included.',
      inputSchema: {
        days: z
          .union([z.literal(7), z.literal(30), z.literal(90)])
          .optional()
          .describe('Also return performance over the last 7, 30 or 90 days.'),
      },
      policy: HOME_POLICY,
      handler: async (args, ctx) => {
        const summary = await deps.home.getSummary(ctx.workspaceId, undefined, {
          channelFilter: notThreads,
        });
        const days =
          typeof args.days === 'number' &&
          (PULSE_RANGES as readonly number[]).includes(args.days)
            ? (args.days as PulseRange)
            : null;
        const trend = days
          ? await deps.home.getPulse(ctx.workspaceId, days, undefined, {
              channelFilter: notThreads,
            })
          : null;

        return {
          thisWeek: {
            from: summary.week.window.from,
            to: summary.week.window.to,
            published: summary.publishedThisWeek,
            goal: summary.weeklyPostGoal,
            onTrack: summary.publishedThisWeek >= summary.weeklyPostGoal,
            pulse: pulseView(summary.week.pulse),
          },
          last7Days: {
            from: summary.window.from,
            to: summary.window.to,
            pulse: pulseView(summary.pulse),
          },
          streakWeeks: summary.streakWeeks,
          channels: summary.channels.map((c) => ({
            channelId: c.channelId,
            followers: c.followers,
            followersGained: c.followersGained,
            growthPct: c.growthPct,
            postsThisWeek: c.postsThisWeek,
          })),
          trend: trend
            ? {
                days: trend.days,
                from: trend.window.from,
                to: trend.window.to,
                pulse: pulseView(trend.pulse),
              }
            : null,
          note: THREADS_SCOPE_NOTE,
        };
      },
    },

    {
      name: 'first_week',
      description:
        "Status of the workspace's first-week plan on Home: the brand Schedura learned (what " +
        "they sell, voice, audience), and the seven starter posts with each one's state " +
        '(drafted, scheduled, published) and whether it can be scheduled. Use for "what is my ' +
        'first week plan", "which starter posts are left". Read-only — scheduling them is ' +
        'done on Home.',
      inputSchema: {},
      policy: HOME_POLICY,
      handler: async (_args, ctx) => {
        const state = await deps.firstWeek.getState(ctx.workspaceId);
        const profile = state.profile;
        // A brand learned from the user's Threads posts is Threads-API data:
        // the words are withheld, the workflow state is not.
        const fromThreads =
          profile?.source === 'posts' &&
          isThreadsOrUnknown(profile.sourcePlatform);

        return withReferences(
          {
            hasChannels: state.hasChannels,
            timezone: state.timezone,
            brand: profile
              ? {
                  status: profile.status,
                  source: profile.source,
                  ...(fromThreads
                    ? { withheld: THREADS_WITHHELD_NOTE }
                    : {
                        sells: profile.sells,
                        voice: profile.voice,
                        audience: profile.audience,
                      }),
                  draftedCount: profile.draftedCount,
                  weekStartsOn: profile.weekStartsOn,
                  weekEndsAt: profile.weekEndsAt,
                  error: profile.error,
                }
              : null,
            posts: state.drafts.map((d) => ({
              id: d.id,
              slot: d.slot,
              status: d.status,
              suggestedAt: d.suggestedAt,
              scheduledAt: d.scheduledAt,
              publishedAt: d.publishedAt,
              caption: d.caption,
              platforms: d.targets.map((t) => t.platform),
              schedulable: d.schedulable,
              blockedReason: d.blockedReason,
            })),
            aiCreditsResetAt: state.tokensResetAt,
            emptyReason: profile
              ? null
              : 'No first-week plan yet. It starts once a channel is connected, from Home.',
          },
          state.drafts.map(draftChip),
        );
      },
    },

    {
      name: 'get_ai_usage',
      description:
        "The workspace's AI credits this month: used, monthly allowance, extra purchased, " +
        'left, and when they reset, plus the last few AI actions. Use for "how many AI ' +
        'credits do I have left". Read-only.',
      inputSchema: {},
      policy: HOME_POLICY,
      handler: async (_args, ctx) => {
        const [usage, recent] = await Promise.all([
          deps.aiUsage.getWorkspaceAiUsage(ctx.workspaceId),
          deps.aiUsage.getRecentUsageLogs(ctx.workspaceId, 10),
        ]);
        return {
          used: usage.used,
          monthlyLimit: usage.limit,
          extraPurchased: usage.extraPurchased,
          remaining: usage.remaining,
          resetsAt: usage.resetsAt
            ? new Date(usage.resetsAt).toISOString().slice(0, 10)
            : null,
          // Name only: the log row carries the member's email, which the
          // answer does not need.
          recent: recent.map((log) => ({
            operation: log.operation,
            credits: log.tokensUsed,
            by: log.user?.name ?? null,
            at: log.createdAt
              ? new Date(log.createdAt).toISOString().slice(0, 10)
              : null,
            success: log.success !== false,
          })),
        };
      },
    },
  ];
}
