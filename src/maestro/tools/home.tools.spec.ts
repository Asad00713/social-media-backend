import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { policyFor } from './tool-policy';
import { createHomeTools, notThreads, type HomeToolDeps } from './home.tools';
import { isReferencePayload } from './references';
import type { HomeSummaryDto, Pulse } from '../../home/dto/home-summary.dto';
import type { FirstWeekState } from '../../first-week/first-week.types';

const CTX: ToolContext = { userId: 'u1', workspaceId: 'ws-1' };

const metric = (value: number) => ({ value, previous: value, deltaPct: 0 });
const PULSE: Pulse = {
  postsPublished: metric(3),
  impressions: metric(900),
  engagements: { ...metric(40), rate: 4.4 },
  followersGained: metric(12),
};
const WINDOW = {
  from: '2026-12-17',
  to: '2026-12-23',
  previousFrom: '2026-12-10',
  previousTo: '2026-12-16',
};

function summary(): HomeSummaryDto {
  return {
    window: WINDOW,
    pulse: PULSE,
    week: { window: WINDOW, pulse: PULSE },
    channels: [
      {
        channelId: 4,
        followers: 100,
        followersGained: 5,
        growthPct: 5,
        postsThisWeek: 2,
      },
    ],
    streakWeeks: 3,
    publishedThisWeek: 2,
    weeklyPostGoal: 4,
  } as HomeSummaryDto;
}

function firstWeek(over: Partial<FirstWeekState> = {}): FirstWeekState {
  return {
    profile: {
      sells: 'Candles',
      voice: ['Warm'],
      audience: 'Gift buyers',
      source: 'posts',
      sourceChannelId: 9,
      sourcePlatform: 'instagram',
      postsRead: 12,
      status: 'ready',
      draftedCount: 7,
      weekStartsOn: '2026-12-21',
      weekEndsAt: '2026-12-27',
      error: null,
    } as FirstWeekState['profile'],
    drafts: [
      {
        id: 'post-1',
        status: 'draft',
        slot: 0,
        suggestedAt: '2026-12-21T09:00:00Z',
        scheduledAt: null,
        publishedAt: null,
        caption: 'Light up your evening',
        mediaUrl: null,
        targets: [
          {
            platform: 'instagram',
            channelId: '9',
            status: 'draft',
            platformPostUrl: null,
          },
        ],
        permalink: null,
        schedulable: true,
        blockedReason: null,
      },
    ] as FirstWeekState['drafts'],
    hasChannels: true,
    timezone: 'Asia/Karachi',
    tokensResetAt: null,
    ...over,
  };
}

function setup(state = firstWeek()) {
  const deps = {
    home: {
      getSummary: jest.fn().mockResolvedValue(summary()),
      getPulse: jest.fn().mockResolvedValue({
        days: 30,
        window: WINDOW,
        pulse: PULSE,
        series: [],
      }),
    },
    firstWeek: { getState: jest.fn().mockResolvedValue(state) },
    aiUsage: {
      getWorkspaceAiUsage: jest.fn().mockResolvedValue({
        used: 120,
        limit: 500,
        extraPurchased: 0,
        remaining: 380,
        resetsAt: new Date('2027-01-01T00:00:00Z'),
      }),
      getRecentUsageLogs: jest.fn().mockResolvedValue([
        {
          operation: 'generate_post',
          tokensUsed: 5,
          createdAt: new Date('2026-12-23T10:00:00Z'),
          success: true,
          user: { name: 'Sam', email: 'sam@example.com' },
        },
      ]),
    },
  } satisfies HomeToolDeps;
  const tools = createHomeTools(deps);
  const byName = (n: string) =>
    tools.find((t) => t.name === n) as AgentToolDefinition;
  return { deps, tools, byName };
}

describe('home tools', () => {
  it('every tool is R0 analytics:view', () => {
    const { tools } = setup();
    expect(tools.map((t) => t.name)).toEqual([
      'get_home',
      'first_week',
      'get_ai_usage',
    ]);
    for (const t of tools) {
      expect(policyFor(t.policy!, {})).toEqual({
        access: 'analytics:view',
        risk: 'R0',
      });
    }
  });

  describe('notThreads', () => {
    it('drops Threads and unknown platforms, keeps known ones', () => {
      expect(notThreads('threads')).toBe(false);
      expect(notThreads('mystery')).toBe(false);
      expect(notThreads('instagram')).toBe(true);
    });
  });

  describe('get_home', () => {
    it('reads the caller workspace with the Threads channel filter', async () => {
      const { deps, byName } = setup();
      const out = (await byName('get_home').handler(
        { workspaceId: 'evil' },
        CTX,
      )) as { thisWeek: { onTrack: boolean; goal: number }; trend: unknown };
      expect(deps.home.getSummary).toHaveBeenCalledWith('ws-1', undefined, {
        channelFilter: notThreads,
      });
      expect(deps.home.getPulse).not.toHaveBeenCalled();
      expect(out.thisWeek).toMatchObject({ goal: 4, onTrack: false });
      expect(out.trend).toBeNull();
    });

    it('a days trend uses the same filter', async () => {
      const { deps, byName } = setup();
      await byName('get_home').handler({ days: 30 }, CTX);
      expect(deps.home.getPulse).toHaveBeenCalledWith('ws-1', 30, undefined, {
        channelFilter: notThreads,
      });
      const filter = deps.home.getPulse.mock.calls[0][3].channelFilter;
      expect(filter('threads')).toBe(false);
    });

    it('ignores a days value outside 7/30/90', async () => {
      const { deps, byName } = setup();
      await byName('get_home').handler({ days: 365 }, CTX);
      expect(deps.home.getPulse).not.toHaveBeenCalled();
    });
  });

  describe('first_week', () => {
    it('returns the plan with draft chips', async () => {
      const { deps, byName } = setup();
      const out = await byName('first_week').handler({}, CTX);
      expect(deps.firstWeek.getState).toHaveBeenCalledWith('ws-1');
      expect(isReferencePayload(out)).toBe(true);
      const data = (out as { data: { brand: { sells: string } } }).data;
      expect(data.brand.sells).toBe('Candles');
    });

    it('withholds a brand learned from Threads posts', async () => {
      const state = firstWeek();
      state.profile = { ...state.profile!, sourcePlatform: 'threads' };
      const { byName } = setup(state);
      const out = (await byName('first_week').handler({}, CTX)) as {
        data: { brand: Record<string, unknown> };
      };
      expect(out.data.brand.sells).toBeUndefined();
      expect(out.data.brand.voice).toBeUndefined();
      expect(out.data.brand.audience).toBeUndefined();
      expect(out.data.brand.withheld).toBeDefined();
      expect(JSON.stringify(out)).not.toContain('Gift buyers');
    });

    it('keeps a described brand (no platform)', async () => {
      const state = firstWeek();
      state.profile = {
        ...state.profile!,
        source: 'described',
        sourcePlatform: null,
      };
      const { byName } = setup(state);
      const out = (await byName('first_week').handler({}, CTX)) as {
        data: { brand: Record<string, unknown> };
      };
      expect(out.data.brand.sells).toBe('Candles');
    });
  });

  describe('get_ai_usage', () => {
    it('reports credits for the caller workspace without member emails', async () => {
      const { deps, byName } = setup();
      const out = (await byName('get_ai_usage').handler({}, CTX)) as {
        remaining: number;
        resetsAt: string;
      };
      expect(deps.aiUsage.getWorkspaceAiUsage).toHaveBeenCalledWith('ws-1');
      expect(deps.aiUsage.getRecentUsageLogs).toHaveBeenCalledWith('ws-1', 10);
      expect(out.remaining).toBe(380);
      expect(out.resetsAt).toBe('2027-01-01');
      expect(JSON.stringify(out)).not.toContain('sam@example.com');
    });
  });
});
