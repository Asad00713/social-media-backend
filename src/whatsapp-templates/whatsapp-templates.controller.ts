import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { RequireCapability } from '../workspace-members/require-capability.decorator';
import { WhatsAppTemplatesService } from './whatsapp-templates.service';
import { PresignTemplateMediaDto } from './dto/presign-template-media.dto';
import { ReadinessQueryDto } from './dto/readiness-query.dto';
import { TemplateMediaService } from './services/template-media.service';
import { TemplateReadinessService } from './services/template-readiness.service';
import { TemplateValidationFilter } from './whatsapp-template-errors';

@Controller('workspaces/:workspaceId/whatsapp-templates')
@UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
export class WhatsAppTemplatesController {
  constructor(
    private readonly service: WhatsAppTemplatesService,
    private readonly media: TemplateMediaService,
    private readonly readinessService: TemplateReadinessService,
  ) {}

  @Get()
  @RequireCapability('inbox:view')
  async list(@Param('workspaceId') workspaceId: string) {
    return this.service.listForWorkspace(workspaceId);
  }

  /**
   * What the WABA has set up at Meta for the types that need it (spec 5.13),
   * cached 60 s; `fresh=1` asks Meta again. Declared above `@Get(':id')` so
   * `readiness` is never read as a template id.
   */
  @Get('readiness')
  @RequireCapability('channels:manage')
  @UseFilters(TemplateValidationFilter)
  async readiness(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Query() query: ReadinessQueryDto,
  ) {
    return this.readinessService.get(workspaceId, query.wabaId, {
      fresh: query.fresh === '1',
    });
  }

  @Post('sync')
  @RequireCapability('inbox:reply')
  @HttpCode(HttpStatus.OK)
  async sync(@Param('workspaceId') workspaceId: string) {
    // Explicit user action — bypass the per-channel throttle.
    return this.service.syncWorkspace(workspaceId, { force: true });
  }

  @Delete(':id')
  @RequireCapability('channels:manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @Param('workspaceId') workspaceId: string,
    @Param('id') id: string,
  ) {
    await this.service.deleteTemplate(workspaceId, id);
  }

  /**
   * A presigned R2 PUT for a header sample (spec 5.7). The builder and the
   * inbox "Ask when sending" both use it, hence `inbox:reply`. The format's
   * type and size caps are checked before anything is signed.
   */
  @Post('uploads/presign')
  @RequireCapability('inbox:reply')
  @UseFilters(TemplateValidationFilter)
  async presignUpload(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Body() dto: PresignTemplateMediaDto,
    @CurrentUser() user: { userId: string },
  ) {
    return this.media.presign(workspaceId, user.userId, dto);
  }
}
