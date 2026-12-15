import { Module, forwardRef } from '@nestjs/common';
import { ChannelsModule } from '../channels/channels.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { WorkspaceRoleModule } from '../workspace-members/workspace-role.module';
import { WhatsAppTemplatesService } from './whatsapp-templates.service';
import { WhatsAppTemplatesController } from './whatsapp-templates.controller';
import { WabaResolver } from './waba-resolver.service';
import { TemplateNamesService } from './template-names.service';
import { TemplateNotifyService } from './template-notify.service';
import { TemplateGraphClient } from './meta/template-graph.client';
import { TemplateMediaService } from './services/template-media.service';
import { TemplateReadinessService } from './services/template-readiness.service';
import { CloudflareR2Service } from '../media/cloudflare-r2.service';

// Task 6 (webhook routing) made this circular: WebhooksController lives in
// InboxModule and now needs WhatsAppTemplatesService, so InboxModule imports
// this module (forwardRef'd on that side). InboxModule -> ChannelsModule is
// already forwardRef'd both ways, which means the ChannelsModule import
// below now sits on a real cycle (InboxModule -> WhatsAppTemplatesModule ->
// ChannelsModule -> ... -> InboxModule) and resolves to undefined at scan
// time without forwardRef here too. Same pattern as channels.module.ts's
// CalendarSyncModule import.
//
// NotificationsModule is forwardRef'd the way InboxModule does it (bell
// notifications); it sits on the same cycle through ChannelsModule.
//
// WorkspaceRoleModule (not the full WorkspaceMembersModule) supplies
// WorkspaceRoleGuard's dependencies. Pulling in WorkspaceMembersModule here
// would drag in BillingModule and re-create the same
// NotificationsModule -> ChannelsModule -> WorkspaceMembers -> Billing ->
// NotificationsModule cycle that channels.module.ts documents avoiding.
@Module({
  imports: [
    forwardRef(() => ChannelsModule),
    forwardRef(() => NotificationsModule),
    WorkspaceRoleModule,
  ],
  controllers: [WhatsAppTemplatesController],
  providers: [
    WhatsAppTemplatesService,
    WabaResolver,
    TemplateNamesService,
    TemplateNotifyService,
    TemplateGraphClient,
    // Its own instance, as maestro.module.ts does: MediaModule's controllers
    // are not needed here, only the R2 client (stateless, env-configured).
    CloudflareR2Service,
    TemplateMediaService,
    TemplateReadinessService,
  ],
  exports: [
    WhatsAppTemplatesService,
    WabaResolver,
    TemplateNamesService,
    TemplateNotifyService,
    TemplateMediaService,
  ],
})
export class WhatsAppTemplatesModule {}
