import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PlanFeatureGuard } from '../../billing/plan/plan-feature.guard';
import { RequireCapability } from '../../workspace-members/require-capability.decorator';
import { WorkspaceRoleGuard } from '../../workspace-members/workspace-role.guard';
import { CampaignsLaunchGuard } from '../campaigns-launch';
import { CampaignAnalyticsService } from './campaign-analytics.service';

/**
 * Registered before CampaignsController: its `:id` route would otherwise
 * answer `analytics-summary`.
 */
@Controller('campaigns')
@UseGuards(
  JwtAuthGuard,
  CampaignsLaunchGuard,
  WorkspaceRoleGuard,
  PlanFeatureGuard,
)
export class CampaignAnalyticsController {
  constructor(private readonly analytics: CampaignAnalyticsService) {}

  /** The list cards' numbers, one row per campaign that has published. */
  @RequireCapability('analytics:view')
  @Get('workspaces/:workspaceId/analytics-summary')
  async summaries(@Param('workspaceId', ParseUUIDPipe) workspaceId: string) {
    return this.analytics.summaries(workspaceId);
  }

  /** One campaign's Analytics tab. */
  @RequireCapability('analytics:view')
  @Get('workspaces/:workspaceId/:id/analytics')
  async forCampaign(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.analytics.forCampaign(workspaceId, id);
  }
}
