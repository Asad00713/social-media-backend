import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlanFeatureGuard } from '../billing/plan/plan-feature.guard';
import { RequiresFeature } from '../billing/plan/requires-feature.decorator';
import { CampaignsLaunchGuard } from '../campaigns/campaigns-launch';
import { WhatsAppLaunchGuard } from '../channels/whatsapp-launch';
import { TemplateValidationFilter } from '../whatsapp-templates/whatsapp-template-errors';
import { RequireCapability } from '../workspace-members/require-capability.decorator';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { CampaignApprovalService } from './campaign-approval.service';
import { CampaignLifecycleService } from './campaign-lifecycle.service';
import { CampaignOffersService } from './campaign-offers.service';
import { CampaignReadyService } from './campaign-ready.service';
import { CampaignTimesService } from './campaign-times.service';
import { CampaignReportService } from './campaign-report.service';
import { toMessageRules } from './dto/message.dto';
import {
  AnswerStopDto,
  AskApprovalDto,
  ChangeRestDto,
  LaunchDto,
  ResultsCsvQueryDto,
  ReportQueryDto,
  ResultsQueryDto,
  SetTimeRulesDto,
  ResumeDto,
  SendBackDto,
  SetOffersDto,
  TagResultsDto,
  TestMessageDto,
} from './dto/run.dto';
import type {
  CampaignReadyDto,
  CampaignReportDto,
  CampaignResultsDto,
  CampaignTimesDto,
  ChatOffersDto,
  WhatsAppCampaignDto,
} from './types/campaign-api.types';
import { WhatsAppCampaignsService } from './whatsapp-campaigns.service';

interface AuthUser {
  userId: string;
}

/**
 * WhatsApp campaigns: sending one and reading what came of it. Whatever sends
 * messages needs `campaigns:broadcast`; stopping them for a while doesn't. An
 * action answers with the campaign as it is now.
 */
@Controller('whatsapp-campaigns/workspaces/:workspaceId')
@UseGuards(
  JwtAuthGuard,
  CampaignsLaunchGuard,
  WhatsAppLaunchGuard,
  WorkspaceRoleGuard,
  PlanFeatureGuard,
)
@RequiresFeature('inbox:use')
@UseFilters(TemplateValidationFilter)
export class WhatsAppCampaignRunController {
  constructor(
    private readonly campaigns: WhatsAppCampaignsService,
    private readonly lifecycle: CampaignLifecycleService,
    private readonly approval: CampaignApprovalService,
    private readonly readiness: CampaignReadyService,
    private readonly reports: CampaignReportService,
    private readonly offers: CampaignOffersService,
    private readonly repeats: CampaignTimesService,
  ) {}

  /** Whether this person still wants offers, and replies that may say no. */
  @Get('chats/:conversationId/offers')
  @RequireCapability('inbox:view')
  chatOffers(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('conversationId', ParseUUIDPipe) conversationId: string,
  ): Promise<ChatOffersDto> {
    return this.offers.get(workspaceId, conversationId);
  }

  @Put('chats/:conversationId/offers')
  @RequireCapability('inbox:reply')
  setChatOffers(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('conversationId', ParseUUIDPipe) conversationId: string,
    @Body() dto: SetOffersDto,
  ): Promise<ChatOffersDto> {
    return this.offers.set(workspaceId, conversationId, dto.isOn);
  }

  @Post('stop-questions/:questionId')
  @HttpCode(204)
  @RequireCapability('inbox:reply')
  answerStop(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('questionId', ParseUUIDPipe) questionId: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: AnswerStopDto,
  ): Promise<void> {
    return this.offers.answer(workspaceId, user.userId, questionId, dto.answer);
  }

  @Get(':id/ready')
  @RequireCapability('posts:view')
  ready(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<CampaignReadyDto> {
    return this.readiness.ready(workspaceId, id);
  }

  @Post(':id/test')
  @HttpCode(200)
  @RequireCapability('inbox:reply')
  test(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: TestMessageDto,
  ): Promise<{ messageId: string }> {
    return this.readiness.test(workspaceId, user.userId, id, dto);
  }

  /** Launches a draft; for one that waits for approval, this is the yes. */
  @Post(':id/launch')
  @HttpCode(200)
  @RequireCapability('campaigns:broadcast')
  async launch(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: LaunchDto,
  ): Promise<WhatsAppCampaignDto> {
    await this.lifecycle.launch(workspaceId, user.userId, id, dto);
    return this.campaigns.get(workspaceId, id);
  }

  @Post(':id/send-now')
  @HttpCode(200)
  @RequireCapability('campaigns:broadcast')
  async sendNow(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: LaunchDto,
  ): Promise<WhatsAppCampaignDto> {
    await this.lifecycle.sendNow(workspaceId, user.userId, id, dto);
    return this.campaigns.get(workspaceId, id);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequireCapability('campaigns:broadcast')
  async cancel(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<WhatsAppCampaignDto> {
    await this.lifecycle.cancel(workspaceId, user.userId, id);
    return this.campaigns.get(workspaceId, id);
  }

  /** A Member can pause too: it only ever holds messages back. */
  @Post(':id/pause')
  @HttpCode(200)
  @RequireCapability('posts:draft')
  async pause(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<WhatsAppCampaignDto> {
    await this.lifecycle.pause(workspaceId, user.userId, id);
    return this.campaigns.get(workspaceId, id);
  }

  @Post(':id/resume')
  @HttpCode(200)
  @RequireCapability('campaigns:broadcast')
  async resume(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: ResumeDto,
  ): Promise<WhatsAppCampaignDto> {
    await this.lifecycle.resume(workspaceId, user.userId, id, dto);
    return this.campaigns.get(workspaceId, id);
  }

  @Post(':id/stop')
  @HttpCode(200)
  @RequireCapability('campaigns:broadcast')
  async stop(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<WhatsAppCampaignDto> {
    await this.lifecycle.stop(workspaceId, user.userId, id);
    return this.campaigns.get(workspaceId, id);
  }

  @Post(':id/go-first')
  @HttpCode(200)
  @RequireCapability('campaigns:broadcast')
  async goFirst(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<WhatsAppCampaignDto> {
    await this.lifecycle.goFirst(workspaceId, user.userId, id);
    return this.campaigns.get(workspaceId, id);
  }

  /** Another message, or other values, for the people still waiting. */
  @Put(':id/rest')
  @RequireCapability('campaigns:broadcast')
  async changeRest(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: ChangeRestDto,
  ): Promise<WhatsAppCampaignDto> {
    await this.lifecycle.changeRest(workspaceId, user.userId, id, {
      messageId: dto.messageId,
      templateId: dto.templateId,
      rules: toMessageRules(dto.rules),
    });
    return this.campaigns.get(workspaceId, id);
  }

  @Post(':id/retry')
  @HttpCode(200)
  @RequireCapability('campaigns:broadcast')
  async retry(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<WhatsAppCampaignDto> {
    await this.lifecycle.retry(workspaceId, user.userId, id);
    return this.campaigns.get(workspaceId, id);
  }

  @Post(':id/approval')
  @HttpCode(200)
  @RequireCapability('posts:draft')
  async ask(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: AskApprovalDto,
  ): Promise<WhatsAppCampaignDto> {
    await this.approval.ask(workspaceId, user.userId, id, dto);
    return this.campaigns.get(workspaceId, id);
  }

  @Post(':id/approval/remind')
  @HttpCode(200)
  @RequireCapability('posts:draft')
  async remind(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WhatsAppCampaignDto> {
    await this.approval.remind(workspaceId, id);
    return this.campaigns.get(workspaceId, id);
  }

  @Post(':id/approval/take-back')
  @HttpCode(200)
  @RequireCapability('posts:draft')
  async takeBack(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<WhatsAppCampaignDto> {
    await this.approval.takeBack(workspaceId, user.userId, id);
    return this.campaigns.get(workspaceId, id);
  }

  @Post(':id/approval/send-back')
  @HttpCode(200)
  @RequireCapability('campaigns:broadcast')
  async sendBack(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: SendBackDto,
  ): Promise<WhatsAppCampaignDto> {
    await this.approval.sendBack(workspaceId, user.userId, id, dto.note);
    return this.campaigns.get(workspaceId, id);
  }

  @Get(':id/report')
  @RequireCapability('posts:view')
  report(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ReportQueryDto,
  ): Promise<CampaignReportDto> {
    return this.reports.report(workspaceId, id, query.runId);
  }

  /** Every time of a repeating campaign, gone and to come. */
  @Get(':id/times')
  @RequireCapability('posts:view')
  times(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<CampaignTimesDto> {
    return this.repeats.list(workspaceId, id);
  }

  @Post(':id/times/:runId/skip')
  @HttpCode(200)
  @RequireCapability('campaigns:broadcast')
  async skipTime(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @CurrentUser() user: AuthUser,
  ): Promise<CampaignTimesDto> {
    await this.repeats.skip(workspaceId, user.userId, id, runId);
    return this.repeats.list(workspaceId, id);
  }

  @Post(':id/times/:runId/restore')
  @HttpCode(200)
  @RequireCapability('campaigns:broadcast')
  async restoreTime(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @CurrentUser() user: AuthUser,
  ): Promise<CampaignTimesDto> {
    await this.repeats.restore(workspaceId, user.userId, id, runId);
    return this.repeats.list(workspaceId, id);
  }

  /** "Change the special": its blanks and its picture, not the template. */
  @Put(':id/times/:runId/message')
  @RequireCapability('campaigns:broadcast')
  async setTimeRules(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('runId', ParseUUIDPipe) runId: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: SetTimeRulesDto,
  ): Promise<CampaignTimesDto> {
    const rules = dto.rules && toMessageRules(dto.rules);
    await this.repeats.setRules(workspaceId, user.userId, id, runId, rules);
    return this.repeats.list(workspaceId, id);
  }

  @Get(':id/results')
  @RequireCapability('posts:view')
  results(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ResultsQueryDto,
  ): Promise<CampaignResultsDto> {
    return this.reports.results(workspaceId, id, query);
  }

  @Get(':id/results.csv')
  @RequireCapability('contacts:manage')
  async resultsCsv(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ResultsCsvQueryDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const { fileName, body } = await this.reports.resultsCsv(
      workspaceId,
      id,
      query,
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    return body;
  }

  @Post(':id/results/tag')
  @HttpCode(200)
  @RequireCapability('contacts:manage')
  tagResults(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: TagResultsDto,
  ): Promise<{ updated: number; skipped: number }> {
    return this.reports.tag(workspaceId, id, dto);
  }
}
