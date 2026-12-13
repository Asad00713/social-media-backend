import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { AdminAuditService } from '../admin/admin-audit.service';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { SkipSuspendCheck } from '../auth/decorators/skip-suspend-check.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SuperAdminGuard } from '../auth/guards/super-admin.guard';
import type {
  MarketingSyncRun,
  MarketingSyncRunStatus,
} from '../drizzle/schema';
import {
  MarketingContactsRepository,
  type MarketingCounts,
} from './sync/marketing-contacts.repository';
import { MarketingPushService } from './sync/marketing-push.service';

export interface MarketingSyncRunSummary {
  at: string;
  status: MarketingSyncRunStatus;
  pushed: number;
  failed: number;
  error: string | null;
}

/** GET /admin/marketing-sync/status (the API contract). */
export interface MarketingSyncStatusResponse {
  enabled: boolean;
  lastPush: MarketingSyncRunSummary | null;
  lastReverse: MarketingSyncRunSummary | null;
  counts: MarketingCounts;
}

function summary(run: MarketingSyncRun | null): MarketingSyncRunSummary | null {
  if (!run) return null;
  return {
    at: run.startedAt.toISOString(),
    status: run.status,
    pushed: run.pushed,
    failed: run.failed,
    error: run.error,
  };
}

/** Super admins only, with the guards every other /admin route uses. */
@Controller('admin/marketing-sync')
@UseGuards(JwtAuthGuard, SuperAdminGuard)
@SkipSuspendCheck()
export class AdminMarketingSyncController {
  constructor(
    private readonly repo: MarketingContactsRepository,
    private readonly push: MarketingPushService,
    private readonly audit: AdminAuditService,
  ) {}

  @Get('status')
  async status(): Promise<MarketingSyncStatusResponse> {
    const [lastPush, lastReverse, counts] = await Promise.all([
      this.repo.lastRun('push'),
      this.repo.lastRun('reverse'),
      this.repo.counts(),
    ]);
    return {
      enabled: this.push.enabled,
      lastPush: summary(lastPush),
      lastReverse: summary(lastReverse),
      counts,
    };
  }

  /**
   * Resets the attempt count of every failed contact, then runs the push
   * diff now (the same code as the 5-minute cron) and returns how many users
   * were queued. 0 in disabled mode. Audited after success.
   */
  @Post('run')
  @HttpCode(HttpStatus.ACCEPTED)
  async run(
    @CurrentUser() admin: { userId: string },
  ): Promise<{ queued: number }> {
    // The operator's recovery after an outage: failed contacts go back to
    // the fast retry cadence, then the diff queues them now.
    const resetFailed = await this.repo.resetFailedAttempts();
    const result = await this.push.runPush();
    await this.audit.record({
      action: 'marketing_sync.run',
      actorId: admin.userId,
      targetType: 'system',
      targetId: 'marketing-sync',
      targetLabel: 'Sender marketing sync',
      metadata: { queued: result.queued, resetFailed },
    });
    return result;
  }
}
