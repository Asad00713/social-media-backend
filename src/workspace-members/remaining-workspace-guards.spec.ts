/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any -- Reflect metadata reads */
import 'reflect-metadata';
import { REQUIRE_CAPABILITY } from './require-capability.decorator';
import { WorkspaceRoleGuard } from './workspace-role.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdsController } from '../ads/ads.controller';
import { LeadAdsController } from '../ads/lead-ads.controller';
import { AiController } from '../ai/ai.controller';
import { BillingController } from '../billing/billing.controller';
import { CommunityController } from '../community/community.controller';
import { CanvaComposerController } from '../canva/canva-composer.controller';
import { NotificationRoutesController } from '../notifications/notification-routes.controller';
import { InboxController } from '../inbox/inbox.controller';
import { MediaLibraryController } from '../media-library/media-library.controller';
import { MediaSourcesController } from '../media-sources/media-sources.controller';
import { ChannelsController } from '../channels/channels.controller';
import { ConnectLinksController } from '../channels/connect-links/connect-links.controller';
import { WhatsAppTemplatesInboxController } from '../whatsapp-templates/whatsapp-templates-inbox.controller';
import { InboxContactsController } from '../inbox/contacts/inbox-contacts.controller';
import { WhatsAppCampaignsController } from '../whatsapp-campaigns/whatsapp-campaigns.controller';

type Cap =
  | 'posts:view'
  | 'posts:draft'
  | 'posts:publish'
  | 'analytics:view'
  | 'channels:manage'
  | 'channels:connect'
  | 'inbox:view'
  | 'inbox:reply'
  | 'team:view'
  | 'billing:manage'
  | 'contacts:manage';

// Every route of these controllers and the capability it must demand. null means
// the route is deliberately not workspace-gated (public, OAuth callback, webhook,
// user-scoped, or a proxy with no workspace in the path). A route missing from a
// table, or carrying a different capability, fails the spec.
const EXPECTED: Array<
  [string, new (...a: any[]) => object, Record<string, Cap | null>]
> = [
  [
    'AdsController',
    AdsController,
    {
      list: 'analytics:view',
      postsForBoost: 'analytics:view',
      getBoost: 'analytics:view',
      getCampaignInsights: 'analytics:view',
      listCampaigns: 'analytics:view',
      listLeads: 'channels:manage',
      searchInterests: 'analytics:view',
      searchGeoLocations: 'analytics:view',
      searchLanguages: 'analytics:view',
      searchBehaviors: 'analytics:view',
      searchDemographics: 'analytics:view',
      getDeliveryEstimate: 'analytics:view',
      listDrafts: 'posts:view',
      upsertDraft: 'posts:draft',
      getDraft: 'posts:view',
      deleteDraft: 'posts:draft',
      sync: 'channels:manage',
      createBoost: 'channels:manage',
      editBoost: 'channels:manage',
      createLeadCampaign: 'channels:manage',
      updateCampaignStatus: 'channels:manage',
      updateAdSetBudget: 'channels:manage',
    },
  ],
  [
    'LeadAdsController',
    LeadAdsController,
    {
      listRoutes: 'channels:manage',
      createRoute: 'channels:manage',
      updateRoute: 'channels:manage',
      deleteRoute: 'channels:manage',
      testWebhook: 'channels:manage',
    },
  ],
  [
    'AiController',
    AiController,
    {
      getStatus: null,
      getOptions: null,
      getSttInfo: null,
      getWorkspaceUsage: 'analytics:view',
      suggestReply: 'inbox:reply',
      quickReplies: 'inbox:reply',
      generatePost: 'posts:draft',
      generateCaption: 'posts:draft',
      generateHashtags: 'posts:draft',
      generateIdeas: 'posts:draft',
      generateYouTubeMetadata: 'posts:draft',
      repurposeContent: 'posts:draft',
      improvePost: 'posts:draft',
      generateThread: 'posts:draft',
      generateBio: 'posts:draft',
      translateContent: 'posts:draft',
      generateVariations: 'posts:draft',
      generateCaptionVariants: 'posts:draft',
      generatePerChannel: 'posts:draft',
      analyzePost: 'posts:draft',
      transcribeAudio: 'posts:draft',
    },
  ],
  [
    'BillingController',
    BillingController,
    {
      pauseSubscription: null,
      resumeSubscription: null,
      getUserWorkspaceLimits: null,
      getAllPlans: null,
      getUserBillingSummary: null,
      getUserInvoices: null,
      getInvoiceDetails: null,
      getInvoicePdf: null,
      getPaymentMethods: null,
      addPaymentMethod: null,
      setDefaultPaymentMethod: null,
      removePaymentMethod: null,
      createSetupIntent: null,
      syncPaymentMethods: null,
      handleStripeWebhook: null,
      handleLemonSqueezyWebhook: null,
      // Null, like the other two webhooks: a provider POSTs these, so there is
      // no member to check a capability against. The signature IS the
      // authentication, which `paddle-webhook.route.spec.ts` pins.
      handlePaddleWebhook: null,
      // Same again for Polar. Its signature check is pinned by
      // `polar-signature.util.spec.ts`, and the route itself by
      // `billing.controller.spec.ts`.
      handlePolarWebhook: null,
      getSubscription: 'team:view',
      getWorkspaceUsage: 'team:view',
      resetBillingState: 'billing:manage',
      createSubscription: 'billing:manage',
      createCheckoutSession: 'billing:manage',
      cancelSubscription: 'billing:manage',
      recalculateUsage: 'billing:manage',
      getAvailableAddons: 'team:view',
      getCurrentAddons: 'team:view',
      purchaseAddon: 'billing:manage',
      removeAddon: 'billing:manage',
      getPlansForWorkspace: 'team:view',
      previewPlanChange: 'billing:manage',
      changePlan: 'billing:manage',
      downgradeToFree: 'billing:manage',
      getWorkspaceDashboard: 'billing:manage',
      getSubscriptionHistory: 'billing:manage',
      getWorkspaceInvoices: 'billing:manage',
      getUpcomingInvoice: 'billing:manage',
      getBillingOverview: 'billing:manage',
      getProviderInvoices: 'billing:manage',
      createPortalLink: 'billing:manage',
      updateBillingDetails: 'billing:manage',
    },
  ],
  [
    'CommunityController',
    CommunityController,
    {
      getSupportedPlatforms: null,
      getPostComments: 'inbox:view',
      getFullPostComments: 'inbox:view',
      getMentions: 'inbox:view',
      createReply: 'inbox:reply',
    },
  ],
  [
    'CanvaComposerController',
    CanvaComposerController,
    {
      status: 'posts:view',
      designs: 'posts:draft',
      createDesign: 'posts:draft',
      import: 'posts:draft',
      disconnect: 'channels:manage',
    },
  ],
  [
    'NotificationRoutesController',
    NotificationRoutesController,
    {
      list: 'team:view',
      create: 'channels:manage',
      update: 'channels:manage',
      delete: 'channels:manage',
    },
  ],
  [
    'InboxController',
    InboxController,
    {
      listComments: 'inbox:view',
      mentions: 'inbox:view',
      getThread: 'inbox:view',
      markThreadRead: 'inbox:view',
      getCounts: 'inbox:view',
      getWebhookStatus: 'inbox:view',
      listDmConversations: 'inbox:view',
      getDmThread: 'inbox:view',
      markDmRead: 'inbox:view',
      listScheduled: 'inbox:view',
      scheduledCounts: 'inbox:view',
      getScheduled: 'inbox:view',
      reply: 'inbox:reply',
      commentOnPost: 'inbox:reply',
      updateStatus: 'inbox:reply',
      hide: 'inbox:reply',
      updateThreadStatus: 'inbox:reply',
      syncNow: 'inbox:reply',
      sendDm: 'inbox:reply',
      sendDmTemplate: 'inbox:reply',
      createScheduled: 'inbox:reply',
      updateScheduled: 'inbox:reply',
      restoreScheduled: 'inbox:reply',
      cancelScheduled: 'inbox:reply',
      sendNow: 'inbox:reply',
      createUploadUrl: 'inbox:reply',
      deleteDm: 'inbox:reply',
      editDm: 'inbox:reply',
      reactToDm: 'inbox:reply',
      archiveDmConversation: 'inbox:reply',
      archiveCommentThread: 'inbox:reply',
    },
  ],
  [
    'MediaLibraryController',
    MediaLibraryController,
    {
      getLibraryStats: 'posts:view',
      createCategory: 'posts:draft',
      getCategories: 'posts:view',
      getCategoriesGrouped: 'posts:view',
      getCategory: 'posts:view',
      updateCategory: 'posts:draft',
      deleteCategory: 'posts:publish',
      reorderCategories: 'posts:draft',
      createCategoryZipTicket: 'posts:view',
      createMediaItem: 'posts:draft',
      getMediaItems: 'posts:view',
      getRecentMediaItems: 'posts:view',
      getMediaItem: 'posts:view',
      generateMediaItemAltText: 'posts:draft',
      generateAltTextForUrl: 'posts:draft',
      updateMediaItem: 'posts:draft',
      deleteMediaItem: 'posts:draft',
      restoreMediaItem: 'posts:draft',
      recordMediaItemUsage: 'posts:draft',
      getMediaItemUsage: 'posts:view',
      bulkActionMediaItems: 'posts:draft',
      createTemplate: 'posts:draft',
      getTemplates: 'posts:view',
      bulkTemplates: 'posts:draft',
      getTemplate: 'posts:view',
      updateTemplate: 'posts:draft',
      cloneTemplate: 'posts:draft',
      deleteTemplate: 'posts:draft',
      restoreTemplate: 'posts:draft',
      recordTemplateUsage: 'posts:draft',
      createTextSnippet: 'posts:draft',
      getTextSnippets: 'posts:view',
      bulkTextSnippets: 'posts:draft',
      getTextSnippet: 'posts:view',
      updateTextSnippet: 'posts:draft',
      deleteTextSnippet: 'posts:draft',
      restoreTextSnippet: 'posts:draft',
      recordTextSnippetUsage: 'posts:draft',
      createSavedLink: 'posts:draft',
      getSavedLinks: 'posts:view',
      bulkSavedLinks: 'posts:draft',
      getSavedLink: 'posts:view',
      updateSavedLink: 'posts:draft',
      refreshLinkPreview: 'posts:draft',
      deleteSavedLink: 'posts:draft',
      restoreSavedLink: 'posts:draft',
      recordSavedLinkUsage: 'posts:draft',
      getRecycleBin: 'posts:view',
      restoreRecycleBinItems: 'posts:draft',
      deleteRecycleBinItems: 'posts:publish',
      permanentDeleteMediaItem: 'posts:publish',
      permanentDeleteTemplate: 'posts:publish',
      permanentDeleteTextSnippet: 'posts:publish',
      permanentDeleteSavedLink: 'posts:publish',
      emptyRecycleBin: 'posts:publish',
    },
  ],
  [
    'MediaSourcesController',
    MediaSourcesController,
    {
      browse: 'posts:draft',
      import: 'posts:draft',
    },
  ],
  [
    'ChannelsController',
    ChannelsController,
    {
      getWorkspaceChannels: 'posts:view',
      getChannel: 'posts:view',
      lookupMention: 'posts:draft',
      getChannelStats: 'analytics:view',
      getExpiringChannels: 'analytics:view',
      listPinterestBoardsForChannel: 'posts:draft',
      listPinterestBoardSectionsForChannel: 'posts:draft',
      listRedditSubreddits: 'posts:draft',
      listRedditFlairs: 'posts:draft',
      createPinterestBoard: 'channels:manage',
      updatePinterestBoard: 'channels:manage',
      deletePinterestBoard: 'channels:manage',
      createPinterestBoardSection: 'channels:manage',
      createPinterestPin: 'posts:publish',
      uploadYouTubeVideo: 'posts:publish',
      getYouTubeVideoStatus: 'posts:draft',
      listYouTubePlaylistsForChannel: 'posts:draft',
      createLinkedInPost: 'posts:publish',
      getTikTokProfile: 'posts:draft',
      getTikTokVideos: 'analytics:view',
      getTikTokCreatorInfo: 'posts:draft',
      postTikTokVideo: 'posts:publish',
      getTikTokPublishStatus: 'posts:publish',
      waitForTikTokPublish: 'posts:publish',
      listSlackConversations: 'inbox:view',
      listSlackMembers: 'inbox:view',
      joinSlackChannel: 'posts:publish',
      startSlackDm: 'posts:publish',
      createSlackChannel: 'channels:manage',
      listDiscordChannels: 'inbox:view',
      sendDiscordChannelMessage: 'posts:publish',
      createDiscordChannel: 'channels:manage',
      initiateOAuth: 'channels:connect',
      oauthConnectError: null,
      oauthConnectSuccess: null,
      oauthCallback: null,
      completeOAuth: 'channels:connect',
      updateChannel: 'channels:manage',
      updateDiscordInboxChannels: 'channels:manage',
      deleteChannel: 'channels:connect',
      restoreChannel: 'channels:connect',
      deleteYoutubeData: 'channels:connect',
      reorderChannels: 'channels:manage',
      refreshToken: 'channels:manage',
      reconnectChannel: 'channels:connect',
      forceConnected: 'channels:connect',
      getFacebookPages: null,
      debugFacebookToken: null,
      connectFacebookPage: 'channels:connect',
      listFacebookPagesForChannel: 'posts:draft',
      getFacebookUser: null,
      connectPinterest: 'channels:connect',
      getPinterestUser: null,
      getPinterestBoards: null,
      connectYouTube: 'channels:connect',
      getYouTubeChannel: null,
      getYouTubePlaylists: null,
      getYouTubeCategories: null,
      connectLinkedIn: 'channels:connect',
      getLinkedInProfile: null,
      getLinkedInOrganizations: null,
      connectTikTok: 'channels:connect',
      connectTwitter: 'channels:connect',
      getTwitterProfile: null,
      getTwitterTweets: null,
      initiateTwitterOAuth1: 'channels:connect',
      twitterOAuth1Callback: null,
      connectInstagram: 'channels:connect',
      getInstagramProfileWithToken: null,
      connectInstagramWithUserToken: 'channels:connect',
      getInstagramProfile: null,
      getInstagramMedia: null,
      getInstagramInsights: null,
      postImageToInstagram: null,
      postVideoToInstagram: null,
      postCarouselToInstagram: null,
      postStoryToInstagram: null,
      postStoryToFacebook: null,
      instagramDeauthorize: null,
      connectThreads: 'channels:connect',
      getThreadsProfile: null,
      getThreadsPosts: null,
      getThreadInsights: null,
      postTextToThreads: null,
      postImageToThreads: null,
      postVideoToThreads: null,
      postCarouselToThreads: null,
      threadsDeauthorize: null,
      connectBluesky: 'channels:connect',
      getBlueskyProfile: null,
      getBlueskyPosts: null,
      refreshBlueskySession: null,
      postTextToBluesky: null,
      postImageToBluesky: null,
      postVideoToBluesky: null,
      postLinkToBluesky: null,
      deleteBlueskyPost: null,
      initiateMastodonOAuth: 'channels:connect',
      mastodonOAuthCallback: null,
      getMastodonProfile: null,
      getMastodonPosts: null,
      postTextToMastodon: null,
      postImageToMastodon: null,
      postVideoToMastodon: null,
      deleteMastodonPost: null,
      connectGoogleDrive: 'channels:connect',
      getDriveFile: null,
      getDriveUserInfo: null,
      verifyDriveAccess: null,
      connectGooglePhotos: 'channels:connect',
      listPhotosMedia: null,
      listPhotosOnly: null,
      listPhotosVideos: null,
      listPhotosAlbums: null,
      getPhotosMediaItem: null,
      verifyPhotosAccess: null,
      listCalendars: null,
      getPrimaryCalendar: null,
      listCalendarEvents: null,
      createCalendarEvent: null,
      createPostCalendarEvent: null,
      updateCalendarEvent: null,
      deleteCalendarEvent: null,
      getCalendarEvent: null,
      markEventPublished: null,
      markEventFailed: null,
      verifyCalendarAccess: null,
      listOutlookCalendars: null,
      getOutlookPrimaryCalendar: null,
      listOutlookCalendarEvents: null,
      createOutlookCalendarEvent: null,
      createOutlookPostCalendarEvent: null,
      updateOutlookCalendarEvent: null,
      deleteOutlookCalendarEvent: null,
      getOutlookCalendarEvent: null,
      markOutlookEventPublished: null,
      markOutlookEventFailed: null,
      verifyOutlookCalendarAccess: null,
      connectOneDrive: 'channels:connect',
      getOneDriveUserInfo: null,
      listOneDriveMedia: null,
      listOneDriveImages: null,
      listOneDriveVideos: null,
      listOneDriveFolders: null,
      searchOneDrive: null,
      getOneDriveItem: null,
      getOneDriveDownloadUrl: null,
      verifyOneDriveAccess: null,
      connectDropbox: 'channels:connect',
      getDropboxUserInfo: null,
      getDropboxSpaceUsage: null,
      listDropboxFolder: null,
      listDropboxMedia: null,
      listDropboxImages: null,
      listDropboxVideos: null,
      listDropboxFolders: null,
      searchDropbox: null,
      getDropboxMetadata: null,
      getDropboxDownloadLink: null,
      verifyDropboxAccess: null,
      searchUnsplashPhotos: null,
      getRandomUnsplashPhotos: null,
      getCuratedUnsplashPhotos: null,
      getUnsplashPhoto: null,
      trackUnsplashDownload: null,
      connectTelegramBot: 'channels:connect',
      getWhatsAppEmbeddedSignupConfig: null,
      connectWhatsApp: 'channels:connect',
      connectWhatsAppEmbeddedSignup: 'channels:connect',
    },
  ],
  [
    'ConnectLinksController',
    ConnectLinksController,
    {
      create: 'channels:connect',
      list: 'channels:connect',
      get: 'channels:connect',
      resend: 'channels:connect',
      revoke: 'channels:connect',
    },
  ],
  [
    'WhatsAppTemplatesInboxController',
    WhatsAppTemplatesInboxController,
    {
      pickerData: 'inbox:view',
    },
  ],
  [
    'InboxContactsController',
    InboxContactsController,
    {
      list: 'inbox:view',
      tags: 'inbox:view',
      exportCsv: 'contacts:manage',
      get: 'inbox:view',
      create: 'inbox:reply',
      update: 'inbox:reply',
      remove: 'contacts:manage',
      bulkDelete: 'contacts:manage',
      bulkTags: 'inbox:reply',
      createImport: 'inbox:reply',
      importRows: 'inbox:reply',
      finishImport: 'inbox:reply',
      match: 'inbox:reply',
    },
  ],
  [
    'WhatsAppCampaignsController',
    WhatsAppCampaignsController,
    {
      create: 'posts:draft',
      files: 'posts:view',
      earlier: 'posts:view',
      get: 'posts:view',
      update: 'posts:draft',
      remove: 'posts:draft',
      duplicate: 'posts:draft',
      setMessage: 'posts:draft',
      changeLists: 'posts:draft',
      countLists: 'posts:draft',
      summary: 'posts:view',
      people: 'posts:view',
      leftOutCsv: 'contacts:manage',
      confirmOptIn: 'posts:draft',
    },
  ],
];

const WS_PARAM = /:(workspaceId|wsId|wid)/;

function routePath(ctrl: object, handler: (...a: any[]) => unknown): string {
  const base = Reflect.getMetadata('path', ctrl) as string | string[];
  const sub = Reflect.getMetadata('path', handler) as string | string[];
  const b = Array.isArray(base) ? base[0] : base;
  const s = Array.isArray(sub) ? sub[0] : sub;
  return `/${b ?? ''}/${s ?? ''}`;
}

function guardsOf(ctrl: object, handler: object): unknown[] {
  return [
    ...((Reflect.getMetadata('__guards__', ctrl) as unknown[]) ?? []),
    ...((Reflect.getMetadata('__guards__', handler) as unknown[]) ?? []),
  ];
}

describe.each(EXPECTED)('%s workspace guard', (_name, Ctrl, expected) => {
  const proto = Ctrl.prototype as Record<string, (...a: any[]) => unknown>;
  const handlers = Object.getOwnPropertyNames(proto).filter(
    (n) =>
      n !== 'constructor' &&
      Reflect.getMetadata('path', proto[n]) !== undefined,
  );

  it('covers every route handler, none missing from the table', () => {
    expect(handlers.sort()).toEqual(Object.keys(expected).sort());
  });

  it.each(Object.entries(expected))('%s requires %s', (handler, cap) => {
    const actual = (Reflect.getMetadata(REQUIRE_CAPABILITY, proto[handler]) ??
      Reflect.getMetadata(REQUIRE_CAPABILITY, Ctrl)) as Cap | undefined;
    expect(actual ?? null).toBe(cap);
    if (cap) {
      expect(guardsOf(Ctrl, proto[handler])).toContain(WorkspaceRoleGuard);
      expect(guardsOf(Ctrl, proto[handler])).toContain(JwtAuthGuard);
    }
  });

  it('every route with a workspace path param carries a capability', () => {
    const open = handlers.filter(
      (n) => WS_PARAM.test(routePath(Ctrl, proto[n])) && expected[n] === null,
    );
    expect(open).toEqual([]);
  });
});
