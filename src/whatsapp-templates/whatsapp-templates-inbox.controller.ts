import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlanFeatureGuard } from '../billing/plan/plan-feature.guard';
import { RequiresFeature } from '../billing/plan/requires-feature.decorator';
import { WhatsAppLaunchGuard } from '../channels/whatsapp-launch';
import { CurrentWorkspaceRole } from '../workspace-members/current-workspace-role.decorator';
import { RequireCapability } from '../workspace-members/require-capability.decorator';
import type { WorkspaceRole } from '../workspace-members/role-capabilities';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { TemplatePickerService } from './services/template-picker.service';

/**
 * The Inbox's template picker (spec 5.10). Behind the tester gate (ruling R1)
 * and the Inbox plan feature, in the same guard order as the Library: the
 * launch guard reads `req.user`, so JwtAuthGuard runs first.
 */
@Controller('inbox/workspaces/:workspaceId')
@UseGuards(
  JwtAuthGuard,
  WhatsAppLaunchGuard,
  WorkspaceRoleGuard,
  PlanFeatureGuard,
)
@RequiresFeature('inbox:use')
export class WhatsAppTemplatesInboxController {
  constructor(private readonly picker: TemplatePickerService) {}

  @Get('dms/:threadKey/whatsapp-templates')
  @RequireCapability('inbox:view')
  async pickerData(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('threadKey') threadKey: string,
    @CurrentWorkspaceRole() role: WorkspaceRole | 'SUPER_ADMIN' | undefined,
  ) {
    return this.picker.forThread(workspaceId, threadKey, role);
  }
}
