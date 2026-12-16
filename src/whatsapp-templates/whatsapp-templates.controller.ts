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
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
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
import { AddLanguageDto } from './dto/add-language.dto';
import { CreateSavedPlaceDto } from './dto/create-saved-place.dto';
import { CreateDraftDto } from './dto/create-draft.dto';
import { DeleteTemplateQuery } from './dto/delete-template.query';
import { EditTemplateDto } from './dto/edit-template.dto';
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
import { PresignTemplateMediaDto } from './dto/presign-template-media.dto';
import { LibraryQueryDto } from './dto/library-query.dto';
import { ReadinessQueryDto } from './dto/readiness-query.dto';
import { UseLibraryTemplateDto } from './dto/use-library-template.dto';
import { SubmitDraftDto } from './dto/submit-draft.dto';
import { TemplateGroupOpsService } from './services/template-group-ops.service';
import { TemplateLibraryService } from './services/template-library.service';
import { TemplateMediaService } from './services/template-media.service';
import { TemplateReadinessService } from './services/template-readiness.service';
import { SavedPlacesService } from './services/saved-places.service';
import { TemplateWritesService } from './services/template-writes.service';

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
 * `accounts`, `name-availability`, `readiness`, `library`, `saved-places` and
 * `drafts` are never read as an id.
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
    private readonly templateSync: TemplateSyncService,
    private readonly reads: TemplateReadService,
    private readonly names: TemplateNamesService,
    private readonly drafts: TemplateDraftsService,
    private readonly testSend: TemplateTestSendService,
    private readonly media: TemplateMediaService,
    private readonly readinessService: TemplateReadinessService,
    private readonly writes: TemplateWritesService,
    private readonly groupOps: TemplateGroupOpsService,
    private readonly library: TemplateLibraryService,
    private readonly places: SavedPlacesService,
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

  /**
   * What the WABA has set up at Meta for the types that need it (spec 5.13),
   * cached 60 s; `fresh=1` asks Meta again. Declared above `@Get(':id')` so
   * `readiness` is never read as a template id.
   */
  @Get('readiness')
  @RequireCapability('channels:manage')
  async readiness(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Query() query: ReadinessQueryDto,
  ) {
    return this.readinessService.get(workspaceId, query.wabaId, {
      fresh: query.fresh === '1',
    });
  }

  /**
   * One page of Meta's template library (spec 5.13), with the acting token.
   * Declared above `@Get(':id')` so `library` is never read as a template id.
   */
  @Get('library')
  @RequireCapability('channels:manage')
  async libraryPage(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Query() query: LibraryQueryDto,
  ) {
    return this.library.browse(workspaceId, query);
  }

  /**
   * Uses a library item unchanged (spec 5.13): 201 with the new row once
   * Meta answered, 202 with the row as it stands (SUBMITTING) when it did
   * not (reconcile #34).
   */
  @Post('library/use')
  @RequireCapability('channels:manage')
  async useLibraryTemplate(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: UseLibraryTemplateDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.library.use(workspaceId, user.userId, dto);
    res.status(result.httpStatus);
    return result.body;
  }

  /**
   * This workspace's saved places for location headers (spec 5.13), by name.
   * Declared above `@Get(':id')` so `saved-places` is never read as an id.
   */
  @Get('saved-places')
  @RequireCapability('inbox:reply')
  async savedPlaces(@Param('workspaceId', ParseUUIDPipe) workspaceId: string) {
    return this.places.list(workspaceId);
  }

  /** Saves a place for location headers (spec 5.13): 201 with the place. */
  @Post('saved-places')
  @RequireCapability('channels:manage')
  @HttpCode(HttpStatus.CREATED)
  async createSavedPlace(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateSavedPlaceDto,
  ) {
    return this.places.create(workspaceId, user.userId, dto);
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

  /**
   * Sends a draft to Meta for review (spec 5.6.2): 200 with the row once Meta
   * answered, 202 `{ status: 'SUBMITTING' }` when it did not (the sync
   * settles it).
   */
  @Post('drafts/:id/submit')
  @RequireCapability('channels:manage')
  async submitDraft(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', TemplateIdPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: SubmitDraftDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.writes.submit(
      workspaceId,
      user.userId,
      id,
      dto.draftVersion,
    );
    res.status(result.httpStatus);
    return result.body;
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

  /**
   * Edits a template Meta holds (spec 5.6.3): 200 with the row once Meta
   * accepted it, 202 with the row as it stands when Meta did not answer.
   */
  @Post(':id/edit')
  @RequireCapability('channels:manage')
  async edit(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', TemplateIdPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: EditTemplateDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.writes.edit(workspaceId, user.userId, id, {
      spec: dto.spec,
      ttlSeconds: dto.ttlSeconds,
    });
    res.status(result.httpStatus);
    return result.body;
  }

  /**
   * Adds a language to the template as a new DRAFT (spec 5.6.5), copied from
   * this row or started empty. 201 with the new row.
   */
  @Post(':id/languages')
  @RequireCapability('channels:manage')
  async addLanguage(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', TemplateIdPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: AddLanguageDto,
  ) {
    return this.groupOps.addLanguage(workspaceId, user.userId, id, {
      language: dto.language,
      startFrom: dto.startFrom,
    });
  }

  /** Duplicates this row as a new DRAFT (spec 5.6.6). 201 with the new row. */
  @Post(':id/duplicate')
  @RequireCapability('channels:manage')
  async duplicate(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', TemplateIdPipe) id: string,
    @CurrentUser() user: AuthUser,
  ) {
    return this.groupOps.duplicate(workspaceId, user.userId, id);
  }

  /**
   * Deletes one language (`scope=language`, the default) or the whole
   * template with its drafts (`scope=all`), Meta first (spec 5.6.4). 204.
   */
  @Delete(':id')
  @RequireCapability('channels:manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('id', TemplateIdPipe) id: string,
    @Query() q: DeleteTemplateQuery,
  ) {
    await this.groupOps.delete(workspaceId, id, q.scope ?? 'language');
  }

  /**
   * A presigned R2 PUT for a header sample (spec 5.7). The builder and the
   * inbox "Ask when sending" both use it, hence `inbox:reply`. The format's
   * type and size caps are checked before anything is signed.
   */
  @Post('uploads/presign')
  @RequireCapability('inbox:reply')
  async presignUpload(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Body() dto: PresignTemplateMediaDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.media.presign(workspaceId, user.userId, dto);
  }
}
