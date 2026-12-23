import type { FollowerRow } from '../../post-performance/followers';
import type { PublishedPost } from '../../post-performance/post-performance';
import {
  campaignPostResults,
  channelAverage,
  daysSoFar,
  summarize,
  type CampaignPostResult,
  type ChannelAverage,
} from './campaign-results';

const NOW = new Date('2026-10-17T12:00:00Z');

const post = (over: Partial<PublishedPost> = {}): PublishedPost => ({
  postId: 'p1',
  channelId: 1,
  publishedOn: '2026-10-01',
  publishedAt: '2026-10-01T09:00:00.000Z',
  likes: 8,
  comments: 1,
  shares: 1,
  impressions: 200,
  reach: 100,
  saved: null,
  follows: null,
  syncedAt: null,
  content: 'hi',
  mediaItems: [],
  imported: false,
  permalink: null,
  mediaType: null,
  ...over,
});

const many = (n: number, over: Partial<PublishedPost> = {}) =>
  Array.from({ length: n }, (_, i) => post({ postId: `b${i}`, ...over }));

const NONE = new Set<string>();

describe('channelAverage', () => {
  it('averages each metric per post, and the rate from the sums', () => {
    const posts = [
      ...many(4, { reach: 100, impressions: 100, likes: 10 }),
      post({ postId: 'big', reach: 600, impressions: 1600, likes: 10 }),
    ].map((p) => ({ ...p, comments: 0, shares: 0 }));
    const avg = channelAverage(1, posts, [], '2026-10-10', NONE);
    expect(avg.reach).toBe(200);
    expect(avg.impressions).toBe(400);
    expect(avg.engagements).toBe(10);
    // 50 engagements over 2,000 views, not the mean of the five rates (8.1%).
    expect(avg.engagementRate).toBe(2.5);
  });

  it('needs 5 posts that report the metric', () => {
    expect(channelAverage(1, many(4), [], '2026-10-10', NONE).reach).toBeNull();
    const posts = [...many(4), post({ postId: 'x', reach: null })];
    const avg = channelAverage(1, posts, [], '2026-10-10', NONE);
    expect(avg.reach).toBeNull();
    expect(avg.impressions).toBe(200);
  });

  it('leaves out the campaign, other channels, unmeasured posts and other dates', () => {
    const unmeasured = {
      likes: null,
      comments: null,
      shares: null,
      impressions: null,
      reach: null,
    };
    const posts = [
      ...many(5),
      post({ postId: 'own', reach: 9999 }),
      post({ postId: 'other', channelId: 2, reach: 9999 }),
      post({ postId: 'blank', ...unmeasured }),
      post({ postId: 'after', publishedOn: '2026-10-10', reach: 9999 }),
      post({ postId: 'old', publishedOn: '2026-07-11', reach: 9999 }),
    ];
    const avg = channelAverage(1, posts, [], '2026-10-10', new Set(['own']));
    expect(avg.reach).toBe(100);
    expect(avg.engagements).toBe(10);
  });

  it('averages followers per day only with 14 reported days', () => {
    const rows = (n: number): FollowerRow[] =>
      Array.from({ length: n }, (_, i) => ({
        channelId: 1,
        date: `2026-09-${String(i + 1).padStart(2, '0')}`,
        followersAtEndOfDay: null,
        followersGained: i % 2 ? 4 : 2,
      }));
    const perDay = (n: number) =>
      channelAverage(1, [], rows(n), '2026-10-10', NONE).followersPerDay;
    expect(perDay(13)).toBeNull();
    expect(perDay(14)).toBe(3);
  });
});

describe('campaignPostResults', () => {
  const slot = {
    date: '2026-10-01',
    time: '09:00',
    channelId: '1',
    postId: 'p1',
  };
  const platforms = new Map([[1, 'instagram']]);

  it('joins a slot to its post on its own channel', () => {
    const [r] = campaignPostResults([slot], [post()], platforms, NOW);
    expect(r).toMatchObject({
      date: '2026-10-01',
      time: '09:00',
      channelId: '1',
      reach: 100,
      engagements: 10,
      engagementRate: 5,
      isSettling: false,
    });
  });

  it('skips a slot with no post out', () => {
    const waiting = { ...slot, postId: null };
    expect(campaignPostResults([waiting], [post()], platforms, NOW)).toEqual(
      [],
    );
    expect(
      campaignPostResults([slot], [post({ channelId: 2 })], platforms, NOW),
    ).toEqual([]);
  });

  it('an unmeasured post has no engagements, rather than 0', () => {
    const blank = post({
      likes: null,
      comments: null,
      shares: null,
      impressions: null,
      reach: null,
    });
    const [r] = campaignPostResults([slot], [blank], platforms, NOW);
    expect(r.engagements).toBeNull();
    expect(r.engagementRate).toBeNull();
  });
});

describe('summarize', () => {
  const result = (over: Partial<CampaignPostResult>): CampaignPostResult => ({
    date: '2026-10-01',
    time: '09:00',
    channelId: '1',
    postId: 'p',
    publishedAt: '2026-10-01T09:00:00.000Z',
    format: 'image',
    permalink: null,
    reach: 100,
    impressions: 200,
    engagements: 10,
    engagementRate: 5,
    isSettling: false,
    ...over,
  });
  const averages = new Map<string, ChannelAverage>([
    [
      '1',
      {
        reach: 80,
        impressions: null,
        engagements: null,
        engagementRate: null,
        followersPerDay: null,
      },
    ],
  ]);

  it('compares only settled posts on channels with an average', () => {
    const s = summarize(
      'c',
      [
        result({}),
        result({ reach: 2, isSettling: true }),
        result({ channelId: '2', reach: 50 }),
      ],
      averages,
      7,
    );
    expect(s.reach).toBe(152);
    expect(s.reachDeltaPct).toBe(25);
    expect(s.followersGained).toBe(7);
  });

  it('is unknown, not 0, when nothing was reported', () => {
    const s = summarize(
      'c',
      [result({ reach: null, impressions: null, engagements: null })],
      averages,
      null,
    );
    expect(s).toEqual({
      campaignId: 'c',
      reach: null,
      reachDeltaPct: null,
      engagementRate: null,
      followersGained: null,
    });
  });
});

describe('daysSoFar', () => {
  it.each([
    ['before it starts', '2026-10-09', null],
    ['midway', '2026-10-12', { from: '2026-10-10', to: '2026-10-12', days: 3 }],
    [
      'after the end',
      '2026-11-01',
      { from: '2026-10-10', to: '2026-10-14', days: 5 },
    ],
  ])('%s', (_name, today, expected) => {
    expect(daysSoFar('2026-10-10', '2026-10-14', today)).toEqual(expected);
  });
});
