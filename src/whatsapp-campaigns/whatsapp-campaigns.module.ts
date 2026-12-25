import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import { ChannelsModule } from '../channels/channels.module';
import { InboxModule } from '../inbox/inbox.module';
import { MediaModule } from '../media/media.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { QUEUES } from '../queue/queue.module';
import { WhatsAppTemplatesModule } from '../whatsapp-templates/whatsapp-templates.module';
import { WorkspaceRoleModule } from '../workspace-members/workspace-role.module';
import { CampaignAccountService } from './campaign-account.service';
import { CampaignApprovalService } from './campaign-approval.service';
import { CampaignAudienceService } from './campaign-audience.service';
import { CampaignChatsService } from './campaign-chats.service';
import { CampaignLifecycleService } from './campaign-lifecycle.service';
import { CampaignNotifyService } from './campaign-notify.service';
import { CampaignOffersService } from './campaign-offers.service';
import { CampaignReadyService } from './campaign-ready.service';
import { CampaignReportService } from './campaign-report.service';
import { CampaignRunService } from './campaign-run.service';
import { CampaignSenderService } from './campaign-sender.service';
import { CampaignSignalsService } from './campaign-signals.service';
import { CampaignTickService } from './campaign-tick.service';
import { CampaignTimesService } from './campaign-times.service';
import {
  CampaignSendProcessor,
  CampaignSignalsProcessor,
} from './campaign.processors';
import { WhatsAppCampaignRunController } from './whatsapp-campaign-run.controller';
import { WhatsAppCampaignsController } from './whatsapp-campaigns.controller';
import { WhatsAppCampaignsService } from './whatsapp-campaigns.service';

// Only AppModule imports this one, so none of these edges is a cycle: Meta's
// webhooks reach it through the signals queue, not through InboxModule.
// CampaignsModule is not needed: its launch guard has no dependencies.
@Module({
  imports: [
    // PlanFeatureGuard's SubscriptionLookupService.
    BillingModule,
    WorkspaceRoleModule,
    ChannelsModule,
    // The number's daily limit and quality, contacts, and the chats.
    InboxModule,
    WhatsAppTemplatesModule,
    NotificationsModule,
    // TemplateImageService: the picture in a form WhatsApp takes.
    MediaModule,
    BullModule.registerQueue(
      { name: QUEUES.WHATSAPP_CAMPAIGN },
      { name: QUEUES.WHATSAPP_CAMPAIGN_SIGNALS },
    ),
  ],
  controllers: [WhatsAppCampaignRunController, WhatsAppCampaignsController],
  providers: [
    WhatsAppCampaignsService,
    CampaignAudienceService,
    CampaignAccountService,
    CampaignNotifyService,
    CampaignRunService,
    CampaignChatsService,
    CampaignSenderService,
    CampaignSignalsService,
    CampaignTickService,
    CampaignTimesService,
    CampaignSendProcessor,
    CampaignSignalsProcessor,
    CampaignLifecycleService,
    CampaignApprovalService,
    CampaignReadyService,
    CampaignReportService,
    CampaignOffersService,
  ],
})
export class WhatsAppCampaignsModule {}
