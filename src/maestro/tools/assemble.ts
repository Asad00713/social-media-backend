import type { AgentToolDefinition } from '../maestro.types';
import type { UsersService } from '../../users/users.service';
import type { WorkspaceService } from '../../workspace/workspace.service';
import type { UnsplashService } from '../../channels/services/unsplash.service';
import type { PexelsService } from '../../pexels/pexels.service';
import type { TavilyService } from '../../ai/services/tavily.service';
import type { DiscordService } from '../../channels/services/discord.service';
import type { SlackService } from '../../channels/services/slack.service';
import type { InboxService } from '../../inbox/inbox.service';
import type { InboxToolDeps } from './inbox.tools';
import type { ScheduledMessagesService } from '../../inbox/services/scheduled-messages.service';
import type { DripService } from '../../drips/drip.service';
import type { PostService } from '../../posts/services/post.service';
import type { ChannelService } from '../../channels/services/channel.service';
import type { CampaignsService } from '../../campaigns/campaigns.service';
import { createUserTools } from './user.tools';
import { createMediaTools } from './media.tools';
import {
  createImageGenerationTools,
  type ImageGenerationToolDeps,
} from './image-generation.tools';
import { createInteractionTools } from './interaction.tools';
import { createPlanTools } from './plan.tools';
import {
  createExportFileTools,
  type ExportFileToolDeps,
} from './export-file.tools';
import { createShowChartTools } from './show-chart.tools';
import { createPlatformRequirementsTools } from './platform-requirements.tools';
import {
  createViewMediaTools,
  type ViewMediaToolDeps,
} from './view-media.tools';
import { createNavigateTools } from './navigate.tools';
import { createWebTools } from './web.tools';
import { createDiscordTools } from './discord.tools';
import { createSlackTools } from './slack.tools';
import { createTelegramTools } from './telegram.tools';
import { createWhatsAppTools } from './whatsapp.tools';
import { createPostTools } from './post.tools';
import { createChannelTools } from './channel.tools';
import { createCampaignTools } from './campaign.tools';
import { createLibraryTools, type LibraryDeps } from './library.tools';
import { createInboxTools } from './inbox.tools';
import { createPlannerTools } from './planner.tools';
import {
  createLibraryManageTools,
  type LibraryManageDeps,
} from './library-manage.tools';
import {
  createCloudImportTools,
  type CloudImportDeps,
} from './cloud-import.tools';
import { createBrandTools, type BrandToolDeps } from './brand.tools';
import { createHomeTools, type HomeToolDeps } from './home.tools';
import { createInsightsTools, type InsightsToolDeps } from './insights.tools';
import { createReportsTools, type ReportsToolDeps } from './reports.tools';
import type { PostCollabDeps } from './post-collab.shared';
import { createPostVersionTools } from './post-versions.tools';
import { createPostCommentTools } from './post-comments.tools';
import { createPlannerNoteTools } from './planner-note.tools';
import { createPostApprovalTools } from './post-approval.tools';
import { createComposeTools, type ComposeToolDeps } from './compose.tools';
import type { InboxActionDeps } from './inbox-actions.deps';
import { createInboxManageTools } from './inbox-manage.tools';
import { createInboxReplyTools } from './inbox-reply.tools';
import { createContactsTools } from './contacts.tools';
import { createWhatsAppOutreachTools } from './whatsapp-outreach.tools';
import {
  createWorkspaceManageTools,
  type WorkspaceManageDeps,
} from './workspace-manage.tools';
import {
  createTeamManageTools,
  type TeamManageDeps,
} from './team-manage.tools';
import {
  createNotificationTools,
  type NotificationToolDeps,
} from './notifications.tools';
import {
  createAccountSettingsTools,
  type AccountSettingsDeps,
} from './account-settings.tools';
import { createBillingTools, type BillingToolDeps } from './billing.tools';
import {
  createIntegrationsTools,
  type IntegrationsDeps,
} from './integrations.tools';
import {
  createMaestroSettingsTools,
  type MaestroSettingsDeps,
} from './maestro-settings.tools';
import { createHelpTools, type HelpDeps } from './help.tools';

/** Parity phase 5: workspace, team, notifications, account, billing, help. */
export interface AccountToolDeps {
  workspace: WorkspaceManageDeps;
  team: TeamManageDeps;
  notifications: NotificationToolDeps;
  account: AccountSettingsDeps;
  billing: BillingToolDeps;
  integrations: IntegrationsDeps;
  maestroSettings: MaestroSettingsDeps;
  help: HelpDeps;
}
import type { MaestroChannelAdminServices } from './channel-admin.shared';
import { createChannelManageTools } from './channel-manage.tools';
import { createConnectLinkTools } from './connect-link.tools';
import { createDiscordInboxTools } from './discord-inbox.tools';
import { createWhatsAppTemplateTools } from './whatsapp-templates.tools';

/** Every service the Maestro tool factories close over. */
export interface MaestroToolDeps {
  users: UsersService;
  workspaces: WorkspaceService;
  unsplash: UnsplashService;
  pexels: PexelsService;
  /**
   * AI image generation (generate_image). Always assembled: on a server
   * without Cloudflare Workers AI configured, the tool answers ok:false
   * saying so, rather than vanishing.
   */
  imageGeneration: ImageGenerationToolDeps;
  /** export_file: where the made CSV / Excel / PDF is stored (R2). */
  exportFile: ExportFileToolDeps;
  /** view_media: the workspace's Library items and posts it looks at. */
  viewMedia: ViewMediaToolDeps;
  tavily: TavilyService;
  discord: DiscordService;
  slack: SlackService;
  inbox: InboxService;
  /** Conversation-model services behind the inbox read tools. */
  conversations: InboxToolDeps;
  posts: PostService;
  channels: ChannelService;
  campaigns: CampaignsService;
  scheduledMessages: ScheduledMessagesService;
  drips: DripService;
  library: LibraryDeps;
  // Parity phase 3: library writes, cloud import, brand, home, insights, reports.
  libraryManage: LibraryManageDeps;
  cloudImport: CloudImportDeps;
  brand: BrandToolDeps;
  home: HomeToolDeps;
  insights: InsightsToolDeps;
  reports: ReportsToolDeps;
  /** Versions, team comments, planner notes and approvals. */
  collab: Omit<PostCollabDeps, 'posts' | 'users'>;
  /**
   * The composer / Planner services behind compose_post, manage_post and
   * get_posting_slots. Absent (a spec that builds the service by hand): those
   * tools are not assembled.
   */
  compose?: ComposeToolDeps;
  /**
   * The inbox / contacts / WhatsApp action services. Optional only so specs
   * that build MaestroService by hand keep compiling; the app always has it.
   */
  inboxActions?: InboxActionDeps;
  // Parity phase 5. The factories only close over these, so a stub works.
  account: AccountToolDeps;
  /** Channel management, connect links, Discord inbox, WhatsApp templates. */
  channelAdmin: MaestroChannelAdminServices;
}

export interface MaestroToolOptions {
  webSearchEnabled: boolean;
  /**
   * Whether the caller has a UI to navigate. False on the bridges, where
   * "I have opened Billing for you" would be a lie — there is no page there.
   */
  canNavigate?: boolean;
  /**
   * Whether the Slack tools are offered. Slack is not offered at launch, so
   * they are off unless `MAESTRO_SLACK_TOOLS` is exactly `true`.
   */
  slackEnabled?: boolean;
}

/** Slack tools are off unless `MAESTRO_SLACK_TOOLS` is exactly `'true'`. */
export function isMaestroSlackEnabled(
  raw: string | undefined = process.env.MAESTRO_SLACK_TOOLS,
): boolean {
  return raw === 'true';
}

/**
 * Legacy outward handlers build their own confirm card unless `confirmed` is
 * set. They are ALWAYS built with the setting on: whether a card is shown is
 * decided by gateTools alone (from the user's setting, the tool's policy and
 * the server's approval), never by a handler skipping its card.
 */
const LEGACY_CARDS = { confirmBeforeSend: true } as const;

/**
 * The full tool set for one turn, ungated.
 *
 * Lives apart from MaestroService so the policy-classification spec can build
 * the very same list the service does: a tool added here without a policy
 * fails that spec instead of shipping unclassified.
 */
export function assembleMaestroTools(
  d: MaestroToolDeps,
  opts: MaestroToolOptions,
): AgentToolDefinition[] {
  const slackEnabled = opts.slackEnabled ?? isMaestroSlackEnabled();
  return [
    ...createUserTools(d.users, d.workspaces),
    ...createMediaTools(d.unsplash, d.pexels),
    ...createImageGenerationTools(d.imageGeneration),
    // Rendering and our own rules: a file, a chart, platform limits, and a
    // look at the workspace's own pictures.
    ...createExportFileTools(d.exportFile),
    ...createShowChartTools(),
    ...createPlatformRequirementsTools(),
    ...createViewMediaTools(d.viewMedia),
    ...(opts.webSearchEnabled ? createWebTools(d.tavily) : []),
    ...createDiscordTools(d.discord, d.inbox, LEGACY_CARDS),
    // Slack is not offered at launch: its tools are not even assembled.
    ...(slackEnabled ? createSlackTools(d.slack, d.inbox, LEGACY_CARDS) : []),
    ...createTelegramTools(d.inbox, LEGACY_CARDS),
    ...createWhatsAppTools(d.inbox, LEGACY_CARDS),
    ...createPostTools(d.posts, LEGACY_CARDS),
    ...(d.compose ? createComposeTools(d.compose) : []),
    ...createChannelTools(d.channels),
    ...createCampaignTools(d.campaigns),
    ...createLibraryTools(d.library),
    ...createInboxTools(d.conversations),
    ...(d.inboxActions
      ? [
          ...createInboxManageTools(d.inboxActions),
          ...createInboxReplyTools(d.inboxActions),
          ...createContactsTools(d.inboxActions),
          ...createWhatsAppOutreachTools(d.inboxActions),
        ]
      : []),
    ...createPlannerTools({
      posts: d.posts,
      scheduledMessages: d.scheduledMessages,
      drips: d.drips,
      workspaces: d.workspaces,
      campaigns: d.campaigns,
    }),
    // Team work on posts: versions, comments, day notes, approvals.
    ...createPostVersionTools(d.collab),
    ...createPostCommentTools(d.collab),
    ...createPlannerNoteTools(d.collab),
    ...createPostApprovalTools({
      ...d.collab,
      posts: d.posts,
      users: d.users,
    }),
    ...createInteractionTools(),
    // The live checklist for long, multi-step tasks.
    ...createPlanTools(),
    // Only where there is a page to navigate: the bridges are plain chat.
    ...(opts.canNavigate ? createNavigateTools() : []),
    // Parity phase 3.
    ...createLibraryManageTools(d.libraryManage),
    ...createCloudImportTools(d.cloudImport),
    ...createBrandTools(d.brand),
    ...createHomeTools(d.home),
    ...createInsightsTools(d.insights),
    ...createReportsTools(d.reports),
    // Parity phase 5.
    ...createWorkspaceManageTools(d.account.workspace),
    ...createTeamManageTools(d.account.team),
    ...createNotificationTools(d.account.notifications),
    ...createAccountSettingsTools(d.account.account),
    ...createBillingTools(d.account.billing),
    ...createIntegrationsTools(d.account.integrations),
    ...createMaestroSettingsTools(d.account.maestroSettings),
    ...createHelpTools(d.account.help),
    // Parity phase 6.
    ...createChannelManageTools({ ...d.channelAdmin, channels: d.channels }),
    ...createConnectLinkTools(d.channelAdmin),
    ...createDiscordInboxTools({ channels: d.channels, discord: d.discord }),
    ...createWhatsAppTemplateTools(d.channelAdmin),
  ];
}
