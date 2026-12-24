import { Injectable } from '@nestjs/common';
import { ApprovalPolicyService } from '../../posts/composer/services/approval-policy.service';
import { ComposerSchedulingService } from '../../posts/composer/services/composer-scheduling.service';
import { DraftApprovalService } from '../../posts/composer/services/draft-approval.service';
import { DraftStoreService } from '../../posts/composer/services/draft-store.service';
import { PublishOrchestratorService } from '../../posts/composer/services/publish-orchestrator.service';
import { PostService } from '../../posts/services/post.service';
import { PostDraftsService } from '../../posts/services/post-drafts.service';
import { ChannelService } from '../../channels/services/channel.service';
import { MediaItemService } from '../../media-library/services/media-item.service';
import { LibraryIngestService } from '../../media-library/services/library-ingest.service';
import { TemplateService } from '../../media-library/services/template.service';
import { QueueSlotsService } from '../../planner/services/queue-slots.service';
import { BestTimesService } from '../../planner/services/best-times.service';
import { WorkspaceService } from '../../workspace/workspace.service';
import type { ComposeToolDeps } from './compose.tools';

/**
 * The composer, Planner and Library services the compose tools run
 * through, gathered in one provider so MaestroService takes one more
 * argument instead of eleven (and specs that build it by hand still do).
 */
@Injectable()
export class MaestroComposeDeps implements ComposeToolDeps {
  constructor(
    readonly drafts: DraftStoreService,
    readonly scheduling: ComposerSchedulingService,
    readonly publisher: PublishOrchestratorService,
    readonly approvals: DraftApprovalService,
    readonly approvalPolicy: ApprovalPolicyService,
    readonly posts: PostService,
    readonly postDrafts: PostDraftsService,
    readonly channels: ChannelService,
    readonly library: MediaItemService,
    readonly ingest: LibraryIngestService,
    readonly templates: TemplateService,
    readonly queue: QueueSlotsService,
    readonly bestTimes: BestTimesService,
    readonly workspaces: WorkspaceService,
  ) {}
}
