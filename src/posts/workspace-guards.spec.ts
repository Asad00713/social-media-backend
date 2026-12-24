/* eslint-disable @typescript-eslint/no-unsafe-argument -- Reflect metadata reads */
import 'reflect-metadata';
import { REQUIRE_CAPABILITY } from '../workspace-members/require-capability.decorator';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { PostsController } from './posts.controller';
import { ComposerController } from './composer/composer.controller';
import { CampaignAnalyticsController } from '../campaigns/analytics/campaign-analytics.controller';
import { CampaignsController } from '../campaigns/campaigns.controller';
import { EvergreenController } from '../campaigns/evergreen.controller';
import { DripController } from '../drips/drip.controller';

type Cap =
  | 'posts:view'
  | 'posts:draft'
  | 'posts:publish'
  | 'posts:approve'
  | 'approvals:manage';

// Every workspace route and the capability it must demand. A route missing from
// this table, or carrying a different capability, fails the spec.
const EXPECTED: Array<[string, new (...a: any[]) => object, Record<string, Cap | null>]> = [
  [
    'PostsController',
    PostsController,
    {
      createPost: 'posts:draft',
      getWorkspacePosts: 'posts:view',
      getCalendarPosts: 'posts:view',
      listDrafts: 'posts:view',
      getPost: 'posts:view',
      updatePost: 'posts:draft',
      deletePost: 'posts:draft',
      publishPost: 'posts:publish',
      getPostHistory: 'posts:view',
      setReady: 'posts:draft',
      duplicatePost: 'posts:draft',
      getQueueStatus: null,
      getRateLimitStatus: null,
      getPlatformRateLimitStatus: null,
    },
  ],
  [
    'ComposerController',
    ComposerController,
    {
      saveDraft: 'posts:draft',
      listLabels: 'posts:view',
      listDrafts: 'posts:view',
      getDraft: 'posts:view',
      listVersions: 'posts:view',
      restoreVersion: 'posts:draft',
      deleteDraft: 'posts:draft',
      schedule: 'posts:publish',
      getApproval: 'posts:view',
      setApproval: 'posts:draft',
      approveDraft: 'posts:approve',
      rejectDraft: 'posts:approve',
      // Anyone who drafts reads the board; a member gets only their own.
      listApprovals: 'posts:draft',
      // The confirm dialog for "Approvals off": only the owner changes the
      // policy (review I3).
      countPendingApprovals: 'approvals:manage',
      cancelSchedule: 'posts:publish',
      publish: 'posts:publish',
      linkPreview: 'posts:draft',
    },
  ],
  [
    'CampaignAnalyticsController',
    CampaignAnalyticsController,
    { summaries: 'analytics:view', forCampaign: 'analytics:view' },
  ],
  [
    'CampaignsController',
    CampaignsController,
    {
      statusCounts: 'posts:view',
      spans: 'posts:view',
      list: 'posts:view',
      getOne: 'posts:view',
      createSimple: 'posts:publish',
      createDrip: 'posts:publish',
      update: 'posts:publish',
      remove: 'posts:publish',
      launch: 'posts:publish',
      pause: 'posts:publish',
      resume: 'posts:publish',
      duplicate: 'posts:publish',
      duplicateDay: 'posts:publish',
      addDay: 'posts:publish',
      removeDay: 'posts:publish',
      setDaySkip: 'posts:publish',
      setEventOwn: 'posts:publish',
      setSync: 'posts:publish',
      addEvent: 'posts:publish',
      updateEvent: 'posts:publish',
      removeEvent: 'posts:publish',
      generateAi: 'posts:publish',
      approveAi: 'posts:publish',
      skipAi: 'posts:publish',
    },
  ],
  [
    'EvergreenController',
    EvergreenController,
    {
      createCampaign: 'posts:publish',
      addCategory: 'posts:publish',
      updateCategory: 'posts:publish',
      setCategoryActive: 'posts:publish',
      removeCategory: 'posts:publish',
      addPost: 'posts:publish',
      updatePost: 'posts:publish',
      removePost: 'posts:publish',
      generateVariations: 'posts:publish',
      addVariation: 'posts:publish',
      removeVariation: 'posts:publish',
      checkFreshness: 'posts:publish',
    },
  ],
  [
    'DripController',
    DripController,
    {
      createDripCampaign: 'posts:publish',
      getWorkspaceDripCampaigns: 'posts:view',
      getWorkspaceScheduledDripPosts: 'posts:view',
      getDripCampaign: 'posts:view',
      updateDripCampaign: 'posts:publish',
      deleteDripCampaign: 'posts:publish',
      activateDripCampaign: 'posts:publish',
      pauseDripCampaign: 'posts:publish',
      cancelDripCampaign: 'posts:publish',
      getDripPosts: 'posts:view',
      getDripPost: 'posts:view',
      updateDripPostContent: 'posts:publish',
      approveDripPost: 'posts:publish',
      skipDripPost: 'posts:publish',
      getCampaignHistory: 'posts:view',
      getCampaignStats: 'posts:view',
    },
  ],
];

describe.each(EXPECTED)('%s workspace guard', (_name, Ctrl, expected) => {
  it('runs WorkspaceRoleGuard at class level', () => {
    const guards: unknown[] = Reflect.getMetadata('__guards__', Ctrl) ?? [];
    expect(guards).toContain(WorkspaceRoleGuard);
  });

  it('covers every route handler, none missing from the table', () => {
    const handlers = Object.getOwnPropertyNames(Ctrl.prototype).filter(
      (n) =>
        n !== 'constructor' &&
        Reflect.getMetadata('path', Ctrl.prototype[n as keyof object]) !== undefined,
    );
    expect(handlers.sort()).toEqual(Object.keys(expected).sort());
  });

  it.each(Object.entries(expected))('%s requires %s', (handler, cap) => {
    const fn = Ctrl.prototype[handler as keyof object];
    const actual = Reflect.getMetadata(REQUIRE_CAPABILITY, fn) as Cap | undefined;
    expect(actual ?? null).toBe(cap);
  });
});
