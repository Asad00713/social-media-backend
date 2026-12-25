import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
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
import { CurrentWorkspaceRole } from '../workspace-members/current-workspace-role.decorator';
import { RequireCapability } from '../workspace-members/require-capability.decorator';
import {
  roleCan,
  type WorkspaceRole,
} from '../workspace-members/role-capabilities';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { CampaignAudienceService } from './campaign-audience.service';
import type { Editor } from './campaign.repository';
import {
  CreateWhatsAppCampaignDto,
  toRepeat,
  UpdateWhatsAppCampaignDto,
} from './dto/campaign.dto';
import {
  AddFollowUpDto,
  SetFollowUpDto,
  SetMessageDto,
  toMessageRules,
} from './dto/message.dto';
import {
  ChangeListsDto,
  ConfirmOptInDto,
  CountListsDto,
  PeopleQueryDto,
} from './dto/people.dto';
import type {
  CampaignPeopleDto,
  CampaignSummaryDto,
  EarlierCampaignDto,
  UsedFileDto,
  WhatsAppCampaignDto,
} from './types/campaign-api.types';
import { WhatsAppCampaignsService } from './whatsapp-campaigns.service';

interface AuthUser {
  userId: string;
}

type CallerRole = WorkspaceRole | 'SUPER_ADMIN' | undefined;

const editorOf = (role: CallerRole): Editor => ({
  canBroadcast:
    role === 'SUPER_ADMIN' ||
    (role !== undefined && roleCan(role, 'campaigns:broadcast')),
});

/**
 * WhatsApp campaigns: preparing one. Both tester gates must be open for the
 * person. Static paths come before `:id`. The people search carries a name or
 * a phone in its query; `redactSensitivePath` keeps it out of the logs.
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
export class WhatsAppCampaignsController {
  constructor(
    private readonly campaigns: WhatsAppCampaignsService,
    private readonly audience: CampaignAudienceService,
  ) {}

  @Post()
  @RequireCapability('posts:draft')
  create(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateWhatsAppCampaignDto,
  ): Promise<WhatsAppCampaignDto> {
    return this.campaigns.create(workspaceId, user.userId, dto);
  }

  /** Files imported before, to choose again. */
  @Get('files')
  @RequireCapability('posts:view')
  files(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
  ): Promise<UsedFileDto[]> {
    return this.audience.files(workspaceId);
  }

  /** Earlier campaigns, with how many people each group holds. */
  @Get('earlier')
  @RequireCapability('posts:view')
  earlier(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
  ): Promise<EarlierCampaignDto[]> {
    return this.audience.earlier(workspaceId);
  }

  @Get(':id')
  @RequireCapability('posts:view')
  get(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<WhatsAppCampaignDto> {
    return this.campaigns.get(workspaceId, id);
  }

  @Patch(':id')
  @RequireCapability('posts:draft')
  async update(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentWorkspaceRole() role: CallerRole,
    @Body() dto: UpdateWhatsAppCampaignDto,
  ): Promise<WhatsAppCampaignDto> {
    const saved = await this.campaigns.update(
      workspaceId,
      id,
      { ...dto, repeat: dto.repeat && toRepeat(dto.repeat) },
      editorOf(role),
    );
    return dto.channelId !== undefined || dto.skipRecentDays !== undefined
      ? this.recounted(workspaceId, saved)
      : saved;
  }

  @Delete(':id')
  @HttpCode(204)
  @RequireCapability('posts:draft')
  remove(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.campaigns.remove(workspaceId, id);
  }

  @Post(':id/duplicate')
  @RequireCapability('posts:draft')
  duplicate(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<WhatsAppCampaignDto> {
    return this.campaigns.duplicate(workspaceId, user.userId, id);
  }

  @Put(':id/message')
  @RequireCapability('posts:draft')
  async setMessage(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentWorkspaceRole() role: CallerRole,
    @Body() dto: SetMessageDto,
  ): Promise<WhatsAppCampaignDto> {
    const saved = await this.campaigns.setMessage(
      workspaceId,
      id,
      { templateId: dto.templateId, rules: toMessageRules(dto.rules) },
      editorOf(role),
    );
    return this.recounted(workspaceId, saved);
  }

  /** A follow-up, for the people who don't reply. */
  @Post(':id/messages')
  @RequireCapability('posts:draft')
  addMessage(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentWorkspaceRole() role: CallerRole,
    @Body() dto: AddFollowUpDto,
  ): Promise<WhatsAppCampaignDto> {
    const { templateId, rules, gapDays, goesTo } = dto;
    return this.campaigns.addMessage(workspaceId, id, editorOf(role), {
      templateId,
      rules: rules && toMessageRules(rules),
      gapDays,
      goesTo,
    });
  }

  @Put(':id/messages/:messageId')
  @RequireCapability('posts:draft')
  async setFollowUp(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @CurrentWorkspaceRole() role: CallerRole,
    @Body() dto: SetFollowUpDto,
  ): Promise<WhatsAppCampaignDto> {
    const { templateId, gapDays, goesTo } = dto;
    const rules = toMessageRules(dto.rules);
    const saved = await this.campaigns.setMessage(
      workspaceId,
      id,
      { messageId, templateId, rules, gapDays, goesTo },
      editorOf(role),
    );
    return this.recounted(workspaceId, saved);
  }

  @Delete(':id/messages/:messageId')
  @HttpCode(200)
  @RequireCapability('posts:draft')
  removeMessage(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @CurrentWorkspaceRole() role: CallerRole,
  ): Promise<WhatsAppCampaignDto> {
    return this.campaigns.removeMessage(
      workspaceId,
      id,
      messageId,
      editorOf(role),
    );
  }

  /** The number, the days and the kind of message decide who gets it. */
  private async recounted(
    workspaceId: string,
    saved: WhatsAppCampaignDto,
  ): Promise<WhatsAppCampaignDto> {
    if (saved.status !== 'scheduled') return saved;
    await this.audience.changed(workspaceId, saved.id);
    return this.campaigns.get(workspaceId, saved.id);
  }

  @Patch(':id/lists')
  @RequireCapability('posts:draft')
  changeLists(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentWorkspaceRole() role: CallerRole,
    @Body() dto: ChangeListsDto,
  ): Promise<CampaignSummaryDto> {
    return this.audience.changeLists(workspaceId, id, dto, editorOf(role));
  }

  /** How many people a choice holds, before it is added. */
  @Post(':id/lists/count')
  @HttpCode(200)
  @RequireCapability('posts:draft')
  countLists(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CountListsDto,
  ): Promise<{ people: number }> {
    return this.audience.count(workspaceId, id, dto.lists);
  }

  /** People, who is left out and why, cost, and the days it takes. */
  @Get(':id/summary')
  @RequireCapability('posts:view')
  summary(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<CampaignSummaryDto> {
    return this.audience.summary(workspaceId, id);
  }

  @Get(':id/people')
  @RequireCapability('posts:view')
  people(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: PeopleQueryDto,
  ): Promise<CampaignPeopleDto> {
    return this.audience.people(workspaceId, id, query);
  }

  @Get(':id/people/left-out.csv')
  @RequireCapability('contacts:manage')
  async leftOutCsv(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const { fileName, body } = await this.audience.leftOutCsv(workspaceId, id);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    return body;
  }

  /** "I confirm these 96 people agreed to get WhatsApp messages." */
  @Post(':id/opt-in')
  @HttpCode(200)
  @RequireCapability('posts:draft')
  confirmOptIn(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @CurrentWorkspaceRole() role: CallerRole,
    @Body() dto: ConfirmOptInDto,
  ): Promise<CampaignSummaryDto> {
    return this.audience.confirmOptIn(
      workspaceId,
      user.userId,
      id,
      dto.token,
      editorOf(role),
    );
  }
}
