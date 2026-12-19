import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PlanFeatureGuard } from '../../billing/plan/plan-feature.guard';
import { RequiresFeature } from '../../billing/plan/requires-feature.decorator';
import { WhatsAppLaunchGuard } from '../../channels/whatsapp-launch';
import { RequireCapability } from '../../workspace-members/require-capability.decorator';
import { WorkspaceRoleGuard } from '../../workspace-members/workspace-role.guard';
import { ListWaContactsQuery } from './dto/list-wa-contacts.query';
import { RecordConsentDto } from './dto/record-consent.dto';
import { ResolveNewMessageDto } from './dto/resolve-new-message.dto';
import type {
  MessagingHealthDto,
  ResolveNewMessageResponse,
  WaContactsResponse,
} from './new-message.types';
import { WhatsAppNewMessageService } from './whatsapp-new-message.service';

interface AuthUser {
  userId: string;
  email: string;
}

/**
 * Starting a WhatsApp chat with someone new. Behind the tester gate and the
 * Inbox plan feature, in the same guard order as the template picker: the
 * launch guard reads `req.user`, so JwtAuthGuard runs first. The number travels
 * in the body, never in a URL.
 */
@Controller('inbox/workspaces/:workspaceId')
@UseGuards(
  JwtAuthGuard,
  WhatsAppLaunchGuard,
  WorkspaceRoleGuard,
  PlanFeatureGuard,
)
@RequiresFeature('inbox:use')
export class WhatsAppNewMessageController {
  constructor(private readonly newMessage: WhatsAppNewMessageService) {}

  @Post('whatsapp/new-message/resolve')
  @HttpCode(200)
  @RequireCapability('inbox:reply')
  resolve(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Body() dto: ResolveNewMessageDto,
  ): Promise<ResolveNewMessageResponse> {
    return this.newMessage.resolve(workspaceId, {
      channelId: dto.channelId,
      phone: dto.phone,
    });
  }

  @Post('whatsapp/new-message/consent')
  @HttpCode(200)
  @RequireCapability('inbox:reply')
  async consent(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: RecordConsentDto,
  ): Promise<{ consent: { at: string; byUserId: string | null } }> {
    const consent = await this.newMessage.recordConsent(
      workspaceId,
      user.userId,
      { channelId: dto.channelId, phone: dto.phone },
    );
    return { consent };
  }

  @Get('whatsapp/channels/:channelId/contacts')
  @RequireCapability('inbox:reply')
  contacts(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('channelId', ParseIntPipe) channelId: number,
    @Query() query: ListWaContactsQuery,
  ): Promise<WaContactsResponse> {
    return this.newMessage.contacts(workspaceId, channelId, query.q);
  }

  @Get('whatsapp/channels/:channelId/messaging-health')
  @RequireCapability('inbox:reply')
  health(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('channelId', ParseIntPipe) channelId: number,
  ): Promise<MessagingHealthDto> {
    return this.newMessage.health(workspaceId, channelId);
  }
}
