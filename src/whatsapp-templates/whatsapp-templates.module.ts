import { Module, forwardRef } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import {
  RedisClientCloser,
  RedisClientProvider,
} from '../channels/analytics/redis-client.provider';
import { ChannelsModule } from '../channels/channels.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { WorkspaceRoleModule } from '../workspace-members/workspace-role.module';
import { WhatsAppTemplatesService } from './whatsapp-templates.service';
import { WhatsAppTemplatesController } from './whatsapp-templates.controller';
import { WhatsAppTemplatesInboxController } from './whatsapp-templates-inbox.controller';
import { TemplatePickerService } from './services/template-picker.service';
import { WabaResolver } from './waba-resolver.service';
import { TemplateNamesService } from './template-names.service';
import { TemplateNotifyService } from './template-notify.service';
import { TemplateGraphClient } from './meta/template-graph.client';
import { TemplateMediaService } from './services/template-media.service';
import { TemplateReadinessService } from './services/template-readiness.service';
import { TemplateWritesService } from './services/template-writes.service';
import { TemplateGroupOpsService } from './services/template-group-ops.service';
import { TemplateLibraryService } from './services/template-library.service';
import { SavedPlacesService } from './services/saved-places.service';
import { TemplateWriteRepository } from './repositories/template-write.repository';
import { CloudflareR2Service } from '../media/cloudflare-r2.service';
import { InstagramJpegService } from '../media/instagram-jpeg.service';
import { TemplateImageService } from '../media/template-image.service';
import { TemplateEventsService } from './template-events.service';
import { TemplateSyncService } from './template-sync.service';
import { TemplateWebhooksService } from './template-webhooks.service';
import { TemplateReadService } from './template-read.service';
import { TemplateDraftsService } from './template-drafts.service';
import { TemplateTestSendService } from './services/template-test-send.service';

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
//
// BillingModule supplies PlanFeatureGuard's SubscriptionLookupService (the
// controller is gated on `inbox:use`). It is forwardRef'd the way
// channels.module.ts does it: Billing reaches back here through
// NotificationsModule -> ChannelsModule. WhatsAppLaunchGuard and its
// WhatsAppLaunch come from ChannelsModule's exports.
@Module({
  imports: [
    forwardRef(() => ChannelsModule),
    WorkspaceRoleModule,
    forwardRef(() => BillingModule),
    forwardRef(() => NotificationsModule),
  ],
  controllers: [WhatsAppTemplatesController, WhatsAppTemplatesInboxController],
  providers: [
    WhatsAppTemplatesService,
    WabaResolver,
    TemplateEventsService,
    TemplateNamesService,
    TemplateSyncService,
    TemplateReadService,
    TemplateWebhooksService,
    TemplateNotifyService,
    TemplateGraphClient,
    // Its own instance, as maestro.module.ts does: MediaModule's controllers
    // are not needed here, only the R2 client (stateless, env-configured).
    CloudflareR2Service,
    // The test send's picture check (WebP saved as .jpg → JPEG copy), on
    // this module's own R2 instance, like CloudflareR2Service above.
    InstagramJpegService,
    TemplateImageService,
    TemplateMediaService,
    TemplateReadinessService,
    TemplateDraftsService,
    TemplateTestSendService,
    TemplatePickerService,
    // The test-send limiter's own Redis client, closed on shutdown.
    RedisClientProvider,
    RedisClientCloser,
    TemplateWriteRepository,
    TemplateWritesService,
    TemplateGroupOpsService,
    TemplateLibraryService,
    SavedPlacesService,
  ],
  exports: [
    WhatsAppTemplatesService,
    WabaResolver,
    TemplateEventsService,
    TemplateNamesService,
    TemplateSyncService,
    TemplateReadService,
    TemplateWebhooksService,
    TemplateNotifyService,
    TemplateMediaService,
    TemplateDraftsService,
    // Maestro's whatsapp_template_send lists templates through it.
    TemplatePickerService,
    // Maestro's whatsapp_templates tool: submit, delete and the test send.
    TemplateWritesService,
    TemplateGroupOpsService,
    TemplateTestSendService,
  ],
})
export class WhatsAppTemplatesModule {}
