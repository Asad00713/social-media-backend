import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlanFeatureGuard } from '../billing/plan/plan-feature.guard';
import { RequiresFeature } from '../billing/plan/requires-feature.decorator';
import { WhatsAppLaunchGuard } from '../channels/whatsapp-launch';
import { CurrentWorkspaceRole } from '../workspace-members/current-workspace-role.decorator';
import { RequireCapability } from '../workspace-members/require-capability.decorator';
import {
  roleCan,
  type WorkspaceRole,
} from '../workspace-members/role-capabilities';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { CreateDraftDto } from './dto/create-draft.dto';
import { DeleteTemplateQuery } from './dto/delete-template.query';
import { ListTemplatesQuery } from './dto/list-templates.query';
import { NameAvailabilityQuery } from './dto/name-availability.query';
import { TestSendDto } from './dto/test-send.dto';
import { UpdateDraftDto } from './dto/update-draft.dto';
import type { Viewer } from './lib/template-presenter';
import { TemplateTestSendService } from './services/template-test-send.service';
import { TemplateDraftsService } from './template-drafts.service';
import { TemplateIdPipe } from './template-id.pipe';
import { TemplateNamesService } from './template-names.service';
import { TemplateReadService } from './template-read.service';
import { TemplateSyncService } from './template-sync.service';
import { TemplateValidationFilter } from './whatsapp-template-errors';
import { WhatsAppTemplatesService } from './whatsapp-templates.service';

/** What JwtStrategy puts on `req.user`. */
interface AuthUser {
  userId: string;
}

/** Every draft route requires `channels:manage`, so its caller manages. */
const MANAGER: Viewer = { canManage: true };

/** Managing templates is `channels:manage`; reading never needs it. */
function viewerOf(role: WorkspaceRole | 'SUPER_ADMIN' | undefined): Viewer {
  return {
    canManage:
      role === 'SUPER_ADMIN' ||
      (role !== undefined && roleCan(role, 'channels:manage')),
  };
}

/**
 * WhatsApp message templates (spec 5). Behind the tester gate (ruling R1)
 * and the Inbox plan feature. Guard order matters: the launch guard reads
 * `req.user` (JwtAuthGuard first); the role guard resolves the caller's role
 * before the plan guard runs. Static paths are declared before `:id` so
 * `accounts`, `name-availability` and `drafts` are never read as an id.
 * Webhooks live on the webhooks controller and are never gated.
 */
@Controller('workspaces/:workspaceId/whatsapp-templates')
@UseGuards(
  JwtAuthGuard,
  WhatsAppLaunchGuard,
  WorkspaceRoleGuard,
  PlanFeatureGuard,
)
@RequiresFeature('inbox:use')
@UseFilters(TemplateValidationFilter)
export class WhatsAppTemplatesController {
  constructor(
    private readonly service: WhatsAppTemplatesService,
    private readonly templateSync: TemplateSyncService,
    private readonly reads: TemplateReadService,
    private readonly names: TemplateNamesService,
    private readonly drafts: TemplateDraftsService,
    private readonly testSend: TemplateTestSendService,
  ) {}

  @Get('accounts')
  @RequireCapability('inbox:view')
  async accounts(@Param('workspaceId', ParseUUIDPipe) workspaceId: string) {
    return this.reads.listAccounts(workspaceId);
  }

  @Get('name-availability')
  @RequireCapability('channels:manage')
  async nameAvailability(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Query() query: NameAvailabilityQuery,
  ) {
    return this.names.check(workspaceId, query);
  }

  @Get()
  @RequireCapability('inbox:view')
  async list(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Query() query: ListTemplatesQuery,
    @CurrentWorkspaceRole() role: WorkspaceRole | 'SUPER_ADMIN' | undefined,
  ) {
    return this.reads.listGroups(workspaceId, query, viewerOf(role));
  }

  @Post('sync')
  @RequireCapability('inbox:reply')
  @HttpCode(HttpStatus.OK)
  async sync(@Param('workspaceId', ParseUUIDPipe) workspaceId: string) {
    // Explicit user action: bypass the per-WABA throttle.
    return this.templateSync.syncWorkspace(workspaceId, { force: true });
  }

  @Post('drafts')
  @RequireCapability('channels:manage')
  @HttpCode(HttpStatus.CREATED)
  async createDraft(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateDraftDto,
  ) {
    return this.drafts.create(workspaceId, user.userId, dto, MANAGER);
  }

  @Patch('drafts/:id')
  @RequireCapability('channels:manage')
  @HttpCode(HttpStatus.OK)
  async updateDraft(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', TemplateIdPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: UpdateDraftDto,
  ) {
    return this.drafts.update(workspaceId, user.userId, id, dto);
  }

  /** A test of an approved template to the caller's own number (spec 5.10). */
  @Post(':id/test')
  @RequireCapability('inbox:reply')
  @HttpCode(HttpStatus.OK)
  async sendTest(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', TemplateIdPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: TestSendDto,
  ) {
    return this.testSend.send(workspaceId, user.userId, id, dto);
  }

  @Get(':id')
  @RequireCapability('inbox:view')
  async get(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', TemplateIdPipe) id: string,
    @CurrentWorkspaceRole() role: WorkspaceRole | 'SUPER_ADMIN' | undefined,
  ) {
    return this.reads.getGroup(workspaceId, id, viewerOf(role));
  }

  @Delete(':id')
  @RequireCapability('channels:manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', TemplateIdPipe) id: string,
    @Query() q: DeleteTemplateQuery,
  ) {
    await this.service.deleteTemplate(workspaceId, id, q.scope ?? 'language');
  }
}
