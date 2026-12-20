// Hand-rolled on purpose (no package applies): the routes of our own contacts
// book. Static routes come before `:contactId` so `tags`, `export` and the
// POST verbs are never read as an id.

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
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PlanFeatureGuard } from '../../billing/plan/plan-feature.guard';
import { RequiresFeature } from '../../billing/plan/requires-feature.decorator';
import { WhatsAppLaunchGuard } from '../../channels/whatsapp-launch';
import { RequireCapability } from '../../workspace-members/require-capability.decorator';
import { WorkspaceRoleGuard } from '../../workspace-members/workspace-role.guard';
import { ContactImportsService } from './contact-imports.service';
import { ContactsReadService } from './contacts-read.service';
import { ContactsService } from './contacts.service';
import type {
  ContactDetailDto,
  ContactDto,
  ContactListResponse,
  ContactMatchResponse,
  ContactTagsResponse,
  ImportBatchResult,
  ImportCreatedDto,
  ImportSummaryDto,
} from './contacts.types';
import { BulkContactIdsDto, BulkTagsDto } from './dto/bulk-contacts.dto';
import { CreateContactDto } from './dto/create-contact.dto';
import { CreateImportDto } from './dto/create-import.dto';
import { FinishImportDto } from './dto/finish-import.dto';
import { ImportRowsDto } from './dto/import-rows.dto';
import {
  ExportContactsQuery,
  ListContactsQuery,
} from './dto/list-contacts.query';
import { MatchContactsDto } from './dto/match-contacts.dto';
import { UpdateContactDto } from './dto/update-contact.dto';

interface AuthUser {
  userId: string;
  email: string;
}

/**
 * A workspace's saved contacts. Behind the tester gate and the Inbox plan
 * feature, in the same guard order as New message. Phones and emails travel in
 * bodies (the match and import-row lists), never in a URL; only the search term
 * is a query, and the path redactor strips it from logs.
 */
@Controller('inbox/workspaces/:workspaceId/contacts')
@UseGuards(
  JwtAuthGuard,
  WhatsAppLaunchGuard,
  WorkspaceRoleGuard,
  PlanFeatureGuard,
)
@RequiresFeature('inbox:use')
export class InboxContactsController {
  constructor(
    private readonly contacts: ContactsService,
    private readonly read: ContactsReadService,
    private readonly imports: ContactImportsService,
  ) {}

  @Get()
  @RequireCapability('inbox:view')
  list(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Query() query: ListContactsQuery,
  ): Promise<ContactListResponse> {
    return this.read.list(workspaceId, query);
  }

  @Get('tags')
  @RequireCapability('inbox:view')
  tags(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
  ): Promise<ContactTagsResponse> {
    return this.read.tags(workspaceId);
  }

  @Get('export')
  @RequireCapability('contacts:manage')
  async exportCsv(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Query() query: ExportContactsQuery,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    const { fileName, body } = await this.read.exportCsv(workspaceId, query);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Cache-Control', 'no-store');
    return body;
  }

  @Get(':contactId')
  @RequireCapability('inbox:view')
  get(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('contactId', ParseUUIDPipe) contactId: string,
  ): Promise<ContactDetailDto> {
    return this.read.get(workspaceId, contactId);
  }

  @Post()
  @HttpCode(201)
  @RequireCapability('inbox:reply')
  create(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateContactDto,
  ): Promise<ContactDto> {
    return this.contacts.create(workspaceId, user.userId, dto);
  }

  @Patch(':contactId')
  @RequireCapability('inbox:reply')
  update(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('contactId', ParseUUIDPipe) contactId: string,
    @Body() dto: UpdateContactDto,
  ): Promise<ContactDto> {
    return this.contacts.update(workspaceId, contactId, dto);
  }

  @Delete(':contactId')
  @HttpCode(204)
  @RequireCapability('contacts:manage')
  remove(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('contactId', ParseUUIDPipe) contactId: string,
  ): Promise<void> {
    return this.contacts.remove(workspaceId, contactId);
  }

  @Post('bulk-delete')
  @HttpCode(200)
  @RequireCapability('contacts:manage')
  bulkDelete(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Body() dto: BulkContactIdsDto,
  ): Promise<{ deleted: number }> {
    return this.contacts.bulkDelete(workspaceId, dto.ids);
  }

  @Post('bulk-tags')
  @HttpCode(200)
  @RequireCapability('inbox:reply')
  bulkTags(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Body() dto: BulkTagsDto,
  ): Promise<{ updated: number; skipped: number }> {
    return this.contacts.bulkTags(workspaceId, dto.ids, dto.tag, dto.action);
  }

  @Post('imports')
  @HttpCode(201)
  @RequireCapability('inbox:reply')
  createImport(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateImportDto,
  ): Promise<ImportCreatedDto> {
    return this.imports.create(workspaceId, user.userId, dto);
  }

  @Post('imports/:importId/rows')
  @HttpCode(200)
  @RequireCapability('inbox:reply')
  importRows(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('importId', ParseUUIDPipe) importId: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: ImportRowsDto,
  ): Promise<ImportBatchResult> {
    return this.imports.addRows(workspaceId, user.userId, importId, dto);
  }

  @Post('imports/:importId/finish')
  @HttpCode(200)
  @RequireCapability('inbox:reply')
  finishImport(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('importId', ParseUUIDPipe) importId: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: FinishImportDto,
  ): Promise<ImportSummaryDto> {
    return this.imports.finish(workspaceId, user.userId, importId, dto);
  }

  @Post('match')
  @HttpCode(200)
  @RequireCapability('inbox:reply')
  match(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Body() dto: MatchContactsDto,
  ): Promise<ContactMatchResponse> {
    return this.imports.match(workspaceId, dto);
  }
}
