import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { CampaignsController } from './campaigns.controller';
import { EvergreenController } from './evergreen.controller';
import { CampaignsService } from './campaigns.service';
import { EvergreenService } from './evergreen.service';
import { EvergreenScoringService } from './evergreen-scoring.service';
import { CampaignPublishingService } from './campaign-publishing.service';
import { EvergreenFireProcessor } from './processors/evergreen-fire.processor';
import { EvergreenReconcileCron } from './evergreen-reconcile.cron';
import { CampaignAnalyticsController } from './analytics/campaign-analytics.controller';
import { CampaignAnalyticsService } from './analytics/campaign-analytics.service';
import { InsightsChannelsRepository } from '../insights/insights-channels.repository';
import { PostPerformanceModule } from '../post-performance/post-performance.module';
import { DrizzleModule } from '../drizzle/drizzle.module';
import { WorkspaceRoleModule } from '../workspace-members/workspace-role.module';
import { PostsModule } from '../posts/posts.module';
import { AiModule } from '../ai/ai.module';
// Two things need it, both arriving in the same release: PostQueueService for
// the per-channel scheduling ceiling that campaign slots must respect like any
// other scheduled post, and SubscriptionLookupService for the PlanFeatureGuard
// on this module's controllers. PostsModule imports BillingModule for the
// first reason but does not re-export the service, and BillingModule reaches
// only Stripe/Drizzle/Notifications — none of which import CampaignsModule —
// so this is a plain import, not a forwardRef.
import { BillingModule } from '../billing/billing.module';
import { QUEUES } from '../queue/queue.module';

@Module({
  imports: [
    BillingModule,
    DrizzleModule,
    WorkspaceRoleModule,
    BullModule.registerQueue(
      { name: QUEUES.POST_PUBLISHING },
      { name: QUEUES.EVERGREEN_ROTATION },
    ),
    PostsModule,
    AiModule,
    PostPerformanceModule,
    BillingModule,
  ],
  // Analytics first: CampaignsController's `:id` would answer `analytics-summary`.
  controllers: [
    CampaignAnalyticsController,
    CampaignsController,
    EvergreenController,
  ],
  providers: [
    CampaignsService,
    CampaignPublishingService,
    EvergreenService,
    EvergreenScoringService,
    EvergreenFireProcessor,
    EvergreenReconcileCron,
    CampaignAnalyticsService,
    // Reads only the database; InsightsModule does not export it.
    InsightsChannelsRepository,
  ],
  exports: [CampaignsService],
})
export class CampaignsModule {}
