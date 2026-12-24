import { Module } from '@nestjs/common';
import { ComposerController } from './composer.controller';
import { ComposerValidatorService } from './services/composer-validator.service';
import { MediaValidatorService } from './services/media-validator.service';
import { PayloadResolverService } from './services/payload-resolver.service';
import { ComposerErrorMapperService } from './services/composer-error-mapper.service';
import {
  PublishOrchestratorService,
  CHANNEL_CREDENTIALS_LOOKUP,
} from './services/publish-orchestrator.service';
import { ChannelCredentialsAdapter } from './services/channel-credentials.adapter';
import { DraftStoreService } from './services/draft-store.service';
import { DraftVersionsService } from './services/draft-versions.service';
import { ComposerSchedulingService } from './services/composer-scheduling.service';
import { ApprovalsListService } from './services/approvals-list.service';
import { DraftApprovalService } from './services/draft-approval.service';
import { LinkPreviewService } from './services/link-preview.service';
import { QueueModule } from '../../queue/queue.module';
import { ChannelsModule } from '../../channels/channels.module';
import { DrizzleModule } from '../../drizzle/drizzle.module';
import { EmailModule } from '../../email/email.module';
import { WorkspaceRoleModule } from '../../workspace-members/workspace-role.module';
import { PostsModule } from '../posts.module';
import { CalendarSyncModule } from '../../calendar-sync/calendar-sync.module';
// For PostQueueService — the same scheduling ceiling PostsModule enforces.
import { BillingModule } from '../../billing/billing.module';
// PostLabelsService (labels on save, schedule, publish) and LabelsService
// (the picker's catalogue).
import { LabelsModule } from '../../labels/labels.module';

@Module({
  imports: [
    DrizzleModule,
    // AppLinks, for the approval emails' Planner links.
    EmailModule,
    WorkspaceRoleModule,
    ChannelsModule,
    PostsModule,
    QueueModule,
    BillingModule,
    LabelsModule,
    // For CalendarPushSyncService — reflect composer-scheduled drafts on
    // connected calendars immediately (ComposerModule is not part of the
    // PostsModule <-> CalendarSyncModule cycle, so a plain import is safe).
    CalendarSyncModule,
  ],
  controllers: [ComposerController],
  providers: [
    ComposerValidatorService,
    MediaValidatorService,
    PayloadResolverService,
    ComposerErrorMapperService,
    PublishOrchestratorService,
    DraftStoreService,
    DraftVersionsService,
    ComposerSchedulingService,
    ApprovalsListService,
    DraftApprovalService,
    // ApprovalPolicyService comes from PostsModule (imported above).
    LinkPreviewService,
    ChannelCredentialsAdapter,
    {
      provide: CHANNEL_CREDENTIALS_LOOKUP,
      useExisting: ChannelCredentialsAdapter,
    },
  ],
  exports: [
    ComposerValidatorService,
    PayloadResolverService,
    // For FirstWeekModule: it schedules/unschedules drafts through the composer's own path.
    DraftStoreService,
    ComposerSchedulingService,
    // For Maestro's version, approval and compose tools: the same services
    // the composer's routes call (publish now, "Send for approval", ...).
    DraftVersionsService,
    DraftApprovalService,
    ApprovalsListService,
    PublishOrchestratorService,
  ],
})
export class ComposerModule {}
