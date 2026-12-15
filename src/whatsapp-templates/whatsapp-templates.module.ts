import { Module, forwardRef } from '@nestjs/common';
import { ChannelsModule } from '../channels/channels.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { WorkspaceRoleModule } from '../workspace-members/workspace-role.module';
import { WhatsAppTemplatesService } from './whatsapp-templates.service';
import { WhatsAppTemplatesController } from './whatsapp-templates.controller';
import { WabaResolver } from './waba-resolver.service';
import { TemplateNamesService } from './template-names.service';
import { TemplateNotifyService } from './template-notify.service';
import { TemplateEventsService } from './template-events.service';
import { TemplateSyncService } from './template-sync.service';
import { TemplateWebhooksService } from './template-webhooks.service';

// Task 6 (webhook routing) made this circular: WebhooksController lives in
// InboxModule and needs TemplateWebhooksService (WhatsAppTemplatesService
// before Task 11), so InboxModule imports this module (forwardRef'd on that
// side). InboxModule -> ChannelsModule is already forwardRef'd both ways,
// which means the ChannelsModule import below now sits on a real cycle
// (InboxModule -> WhatsAppTemplatesModule -> ChannelsModule -> ... ->
// InboxModule) and resolves to undefined at scan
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
    TemplateEventsService,
    TemplateSyncService,
    TemplateWebhooksService,
  ],
  exports: [
    WhatsAppTemplatesService,
    WabaResolver,
    TemplateNamesService,
    TemplateNotifyService,
    TemplateEventsService,
    TemplateSyncService,
    TemplateWebhooksService,
  ],
})
export class WhatsAppTemplatesModule {}
