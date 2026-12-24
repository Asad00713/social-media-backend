import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import { ChannelsModule } from '../channels/channels.module';
import { InboxModule } from '../inbox/inbox.module';
import { WhatsAppTemplatesModule } from '../whatsapp-templates/whatsapp-templates.module';
import { WorkspaceRoleModule } from '../workspace-members/workspace-role.module';
import { CampaignAudienceService } from './campaign-audience.service';
import { WhatsAppCampaignsController } from './whatsapp-campaigns.controller';
import { WhatsAppCampaignsService } from './whatsapp-campaigns.service';

// Only AppModule imports this one, so none of these edges is a cycle.
// CampaignsModule is not needed: its launch guard has no dependencies.
@Module({
  imports: [
    // PlanFeatureGuard's SubscriptionLookupService.
    BillingModule,
    WorkspaceRoleModule,
    ChannelsModule,
    // The number's daily limit and quality (WhatsAppNewMessageService).
    InboxModule,
    WhatsAppTemplatesModule,
  ],
  controllers: [WhatsAppCampaignsController],
  providers: [WhatsAppCampaignsService, CampaignAudienceService],
})
export class WhatsAppCampaignsModule {}
