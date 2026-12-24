import { Injectable } from '@nestjs/common';
import { WorkspaceMembersService } from '../../workspace-members/workspace-members.service';
import { InviteLinkService } from '../../workspace-members/invite-link.service';
import { MyWorkspacesService } from '../../users/my-workspaces.service';
import { UserPreferencesService } from '../../users/preferences/user-preferences.service';
import { MarketingEmailsService } from '../../marketing/marketing-emails.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { NotificationsGateway } from '../../notifications/notifications.gateway';
import { NotificationRoutesService } from '../../notifications/notification-routes.service';
import { NotificationPreferencesService } from '../../notification-preferences/notification-preferences.service';
import { NotificationPauseService } from '../../notification-preferences/notification-pause.service';
import { BillingOverviewService } from '../../billing/services/billing-overview.service';
import { PlanChangeService } from '../../billing/services/plan-change.service';
import { SubscriptionService } from '../../billing/services/subscription.service';
import { AddonService } from '../../billing/services/addon.service';
import { UsageService } from '../../billing/services/usage.service';
import { ChannelDisconnectService } from '../../channels/services/channel-disconnect.service';
import { CalendarPushSyncService } from '../../calendar-sync/services/calendar-push-sync.service';
import { FeedbackService } from '../../feedback/feedback.service';
import { AppLinks } from '../../email/links/app-links';
import { BridgeService } from '../bridge/services/bridge.service';
import { WhatsAppAgentService } from '../bridge/whatsapp-agent/whatsapp-agent.service';

/**
 * The services behind the parity phase 5 tools (workspace, team,
 * notifications, account, billing, integrations, Maestro settings, help),
 * injected as ONE MaestroService dependency so the service's constructor —
 * which other branches edit too — grows by a single line.
 *
 * Holds services only; MaestroService maps them onto each tool factory's
 * narrow deps in buildTools.
 */
@Injectable()
export class MaestroAccountToolServices {
  constructor(
    readonly members: WorkspaceMembersService,
    readonly inviteLinks: InviteLinkService,
    readonly myWorkspaces: MyWorkspacesService,
    readonly userPreferences: UserPreferencesService,
    readonly marketing: MarketingEmailsService,
    readonly notifications: NotificationsService,
    readonly notificationsGateway: NotificationsGateway,
    readonly notificationRoutes: NotificationRoutesService,
    readonly notificationPreferences: NotificationPreferencesService,
    readonly notificationPause: NotificationPauseService,
    readonly billingOverview: BillingOverviewService,
    readonly planChange: PlanChangeService,
    readonly subscription: SubscriptionService,
    readonly addons: AddonService,
    readonly usage: UsageService,
    readonly disconnects: ChannelDisconnectService,
    readonly calendars: CalendarPushSyncService,
    readonly feedback: FeedbackService,
    readonly links: AppLinks,
    readonly bridges: BridgeService,
    readonly whatsappAgent: WhatsAppAgentService,
  ) {}
}
