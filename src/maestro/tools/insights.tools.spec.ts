import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { createInsightsTools, type InsightsToolDeps } from './insights.tools';
import { isReferencePayload } from './references';
import { THREADS_WITHHELD_NOTE } from './threads-filter';
import { policyFor } from './tool-policy';

const CTX: ToolContext = { userId: 'u1', workspaceId: 'ws-1' };

/** 1 = Instagram (readable), 2 = Threads, 3 = a platform we do not know. */
const CHANNELS = [
  { id: 1, platform: 'instagram', accountName: 'Shop IG' },
  { id: 2, platform: 'threads', accountName: 'Shop Threads' },
  { id: 3, platform: 'myspace', accountName: 'Mystery' },
];

function post(channelId: number, postId = `p-${channelId}`) {
  return {
    postId,
    channelId,
    publishedAt: '2026-12-01T10:00:00.000Z',
    title: `Post on ${channelId}`,
    content: 'body',
    format: 'image',
    thumbnailUrl: null,
    permalink: null,
    likes: 5,
    comments: 1,
    shares: 0,
    impressions: 100,
    reach: 80,
    engagements: 6,
    engagementRate: 6,
    imported: false,
    usualMultiplier: 1.2,
    isSettling: false,
  };
}

const breakdown = (channelId: number) => ({
  channelId,
  postsPublished: 3,
  impressions: 300,
  reach: 200,
  engagements: 20,
  engagementRate: 6.6,
  followers: 1000,
  followersGained: 10,
  previous: {
    postsPublished: 2,
    impressions: 100,
    engagements: 5,
    followersGained: 2,
  },
  series: [],
  vsUsual: {},
});

interface Calls {
  overview: unknown[][];
  posts: unknown[][];
  postDetail: unknown[][];
  signals: unknown[][];
  growth: unknown[][];
  where: unknown[][];
  channels: string[];
}

function setup(over: { historyDays?: number; briefChannel?: number } = {}): {
  tool: AgentToolDefinition;
  calls: Calls;
} {
  const calls: Calls = {
    overview: [],
    posts: [],
    postDetail: [],
    signals: [],
    growth: [],
    where: [],
    channels: [],
  };
  const all = [1, 2, 3];
  const deps = {
    channels: {
      socialChannels: (ws: string) => {
        calls.channels.push(ws);
        return Promise.resolve(CHANNELS);
      },
    },
    plan: {
      getInsightsHistoryDays: () => Promise.resolve(over.historyDays ?? -1),
    },
    insights: {
      overview: (...a: unknown[]) => {
        calls.overview.push(a);
        return Promise.resolve({
          days: 30,
          window: { from: '2026-11-01', to: '2026-11-30' },
          compare: 'usual',
          timezone: 'UTC',
          channelIds: all,
          stillCollectingFrom: '2026-01-01',
          firstRun: false,
          freshness: all.map((channelId) => ({
            channelId,
            lastSyncedAt: null,
            failing: false,
            isActive: true,
            connectionStatus: 'ok',
            backfill: 'done',
          })),
          kpis: { followers: {} },
          series: [],
          comparisonSeries: null,
          usual: null,
          previousSeries: [],
          channels: all.map(breakdown),
          lane: [],
          top: {
            impressions: all.map((c) => post(c)),
            engagements: all.map((c) => post(c)),
            comments: [post(2)],
          },
          formats: [],
          unknownFormatPosts: 0,
          bestTimes: { cells: [], best: [], ratedPosts: 0 },
          standout: {
            above: [post(1), post(3)],
            below: [post(2)],
            aboveCount: 2,
            belowCount: 1,
          },
          brief: {
            status: 'ready',
            postsCount: 3,
            channelsCount: 1,
            segments: [
              { kind: 'text', text: 'Reach grew, mostly on ' },
              {
                kind: 'channel',
                text: 'the channel',
                channelId: over.briefChannel ?? 1,
              },
            ],
            sources: [],
          },
        });
      },
      posts: (...a: unknown[]) => {
        calls.posts.push(a);
        return Promise.resolve({
          total: { posts: 3 },
          rows: [post(1), post(2), post(3)],
          hasMore: false,
          formatCounts: { all: 3 },
        });
      },
      postDetail: (...a: unknown[]) => {
        calls.postDetail.push(a);
        return Promise.resolve({
          post: {
            ...post(1),
            fullContent: 'full',
            publishedAt: 'x',
            updatedAt: null,
          },
          rank: 1,
          tiles: [],
          verdict: { kind: 'up', title: 'Up', body: '' },
          reasons: [],
          timeline: {
            metric: 'views',
            status: 'ready',
            hours: [],
            values: [],
            usual: null,
          },
        });
      },
      signals: (...a: unknown[]) => {
        calls.signals.push(a);
        return Promise.resolve({
          timezone: 'UTC',
          measuredPosts: 10,
          minPosts: 5,
          bestTimes: {
            slots: 8,
            engagement: { cells: [], best: { weekday: 1, slot: 3 } },
            reach: { cells: [], best: null, available: false },
            usedNightSlots: false,
            useSlot: null,
          },
          whatWorks: {
            format: [],
            topic: { bars: [], untaggedPosts: 0, hasAnyTag: false },
          },
          nextSteps: [
            {
              id: 'a',
              rule: 'format_gap',
              title: 'Try video',
              body: '',
              why: '',
              bars: [],
              cta: { label: 'x' },
            },
            {
              id: 'b',
              rule: 'quiet_channel',
              title: 'Threads quiet',
              body: '',
              why: '',
              channelId: 2,
              lastPostOn: 'x',
              followerLine: null,
              cta: { label: 'x' },
            },
            {
              id: 'c',
              rule: 'repost_hit',
              title: 'Repost',
              body: '',
              why: '',
              postId: 'p-1',
              channelId: 1,
              thumbnailUrl: null,
              postTitle: 't',
              meta: '',
              cta: { label: 'Repost' },
            },
          ],
        });
      },
    },
    audience: {
      growth: (...a: unknown[]) => {
        calls.growth.push(a);
        return Promise.resolve({
          window: { from: '2026-11-01', to: '2026-11-30' },
          total: { current: 1000, change: 10, series: [] },
          channels: [
            {
              channelId: 1,
              platform: 'instagram',
              name: 'Shop IG',
              current: 1000,
              change: 10,
              series: [],
            },
            // Own platform says Threads although the id is a readable one.
            {
              channelId: 1,
              platform: 'threads',
              name: 'odd',
              current: 5,
              change: 1,
              series: [],
            },
            {
              channelId: 2,
              platform: 'threads',
              name: 'Shop Threads',
              current: 50,
              change: 2,
              series: [],
            },
          ],
        });
      },
      channels: (...a: unknown[]) => {
        calls.where.push(a);
        return Promise.resolve({
          channels: [
            {
              channelId: 1,
              platform: 'instagram',
              name: 'Shop IG',
              followerCount: 1000,
              status: 'ok',
              reconnectable: false,
              fetchedAt: null,
              measure: 'followers',
              countries: [],
              cities: [],
              ages: [],
              genders: [],
            },
            {
              channelId: 3,
              platform: 'myspace',
              name: 'Mystery',
              followerCount: 9,
              status: 'ok',
              reconnectable: false,
              fetchedAt: null,
              measure: 'followers',
              countries: [],
              cities: [],
              ages: [],
              genders: [],
            },
          ],
        });
      },
    },
  } as unknown as InsightsToolDeps;
  return { tool: createInsightsTools(deps)[0], calls };
}

/** The data of a result, with or without references. */
function dataOf(result: unknown): Record<string, any> {
  return (isReferencePayload(result) ? result.data : result) as Record<
    string,
    any
  >;
}

/** Every channelId anywhere in a value. */
function channelIdsIn(value: unknown, out = new Set<number>()): Set<number> {
  if (Array.isArray(value)) value.forEach((v) => channelIdsIn(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'channelId' && typeof v === 'number') out.add(v);
      else channelIdsIn(v, out);
    }
  }
  return out;
}

describe('get_insights', () => {
  it('declares analytics:view, R0, no plan gate on reads', () => {
    const { tool } = setup();
    const p = policyFor(tool.policy!, { view: 'overview' });
    expect(p).toEqual({ access: 'analytics:view', risk: 'R0' });
  });

  it('overview reads only the non-Threads channels of ctx.workspaceId', async () => {
    const { tool, calls } = setup();
    await tool.handler({ view: 'overview', workspaceId: 'ws-evil' }, CTX);
    expect(calls.channels).toEqual(['ws-1']);
    expect(calls.overview[0][0]).toBe('ws-1');
    // Aggregates are computed without Threads and the unknown platform.
    expect(calls.overview[0][2]).toBe('1');
  });

  it('overview result carries no Threads or unknown-platform row, and says so', async () => {
    const { tool } = setup();
    const data = dataOf(await tool.handler({ view: 'overview' }, CTX));
    expect([...channelIdsIn(data)]).toEqual([1]);
    expect(data.channels).toHaveLength(1);
    expect(data.top.comments).toEqual([]);
    expect(data.standout.below).toEqual([]);
    expect(data.threadsChannelsExcluded).toBe(2);
    // 2 channels + 2+2+1 top + 1+1 standout + 2 freshness rows dropped.
    expect(data.rowsWithheld).toBe(11);
    expect(data.note).toBe(THREADS_WITHHELD_NOTE);
    expect(data.brief).toBe('Reach grew, mostly on the channel');
  });

  it('drops a brief that names a Threads channel', async () => {
    const { tool } = setup({ briefChannel: 2 });
    const data = dataOf(await tool.handler({ view: 'overview' }, CTX));
    expect(data.brief).toBeNull();
  });

  it('never calls the service when only Threads was asked for', async () => {
    const { tool, calls } = setup();
    const data = dataOf(
      await tool.handler({ view: 'overview', channelIds: [2] }, CTX),
    );
    expect(calls.overview).toHaveLength(0);
    expect(data.found).toBe(false);
  });

  it('clamps the window to the plan history like the route', async () => {
    const { tool, calls } = setup({ historyDays: 7 });
    const data = dataOf(
      await tool.handler({ view: 'overview', days: '30' }, CTX),
    );
    expect(data.historyLimitedTo).toBe(7);
    const period = calls.overview[0][1] as { days: number };
    expect(period.days).toBeLessThanOrEqual(7);
  });

  it('posts view filters rows by channel platform', async () => {
    const { tool, calls } = setup();
    const data = dataOf(
      await tool.handler({ view: 'posts', sort: 'reach' }, CTX),
    );
    expect(calls.posts[0][0]).toBe('ws-1');
    expect(calls.posts[0][2]).toBe('1');
    expect((calls.posts[0][3] as { sort: string }).sort).toBe('reach');
    expect(data.rows.map((r: { channelId: number }) => r.channelId)).toEqual([
      1,
    ]);
    expect(data.rowsWithheld).toBe(2);
  });

  it('post view refuses a Threads channel without reading it', async () => {
    const { tool, calls } = setup();
    const data = dataOf(
      await tool.handler({ view: 'post', postId: 'p-2', channelId: 2 }, CTX),
    );
    expect(calls.postDetail).toHaveLength(0);
    expect(data.found).toBe(false);
  });

  it('post view reads a readable channel for ctx.workspaceId', async () => {
    const { tool, calls } = setup();
    await tool.handler({ view: 'post', postId: 'p-1', channelId: 1 }, CTX);
    expect(calls.postDetail[0]).toEqual(['ws-1', 'p-1', 1]);
  });

  it('signals drops next steps about a Threads channel', async () => {
    const { tool, calls } = setup();
    const data = dataOf(await tool.handler({ view: 'signals' }, CTX));
    expect(calls.signals[0]).toEqual(['ws-1', 'u1', '1']);
    expect(data.nextSteps.map((s: { id: string }) => s.id)).toEqual(['a', 'c']);
    expect(data.rowsWithheld).toBe(1);
  });

  it('audience drops rows by their own platform and by channel', async () => {
    const { tool, calls } = setup();
    const data = dataOf(await tool.handler({ view: 'audience' }, CTX));
    expect(calls.growth[0][0]).toBe('ws-1');
    expect(calls.where[0][2]).toBe('1');
    expect(data.growth).toEqual([
      expect.objectContaining({ channelId: 1, platform: 'instagram' }),
    ]);
    expect(data.demographics).toHaveLength(1);
    expect(data.demographics[0].platform).toBe('instagram');
    expect(data.rowsWithheld).toBe(3);
  });
});
