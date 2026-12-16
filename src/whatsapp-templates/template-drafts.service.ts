import { Inject, Injectable } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import {
  whatsappMessageTemplates,
  type NewWhatsAppMessageTemplate,
} from '../drizzle/schema/whatsapp-templates.schema';
import type { CreateDraftDto } from './dto/create-draft.dto';
import type { UpdateDraftDto } from './dto/update-draft.dto';
import { toMetaLanguage } from './lib/template-language';
import type { Viewer } from './lib/template-presenter';
import { checkSpecShape } from './spec/spec-shape';
import { TemplateEventsService } from './template-events.service';
import { TemplateNamesService } from './template-names.service';
import { TemplateReadService } from './template-read.service';
import type {
  TemplateIssue,
  TemplateLanguageDetail,
} from './types/template-api.types';
import type { TemplateSpec } from './types/template-spec.types';
import { WabaResolver } from './waba-resolver.service';
import { templateError, validationFailed } from './whatsapp-template-errors';

const t = whatsappMessageTemplates;

/** The route that answers with the row needs `channels:manage`. */
const MANAGER: Viewer = { canManage: true };

const NAME_LOCKED_MESSAGE =
  'Name and language can’t be changed after submitting.';

/** The stored spec: the shape check's rebuilt copy, never the request body. */
function shapedSpec(spec: unknown): TemplateSpec {
  const shape = checkSpecShape(spec);
  if (!shape.ok) throw validationFailed(shape.issues);
  return shape.spec;
}

/** The columns that follow the spec, so list filters and sorts see them. */
function specColumns(spec: TemplateSpec) {
  return {
    spec,
    category: spec.category,
    templateType: spec.type,
    parameterFormat: spec.parameterFormat,
  };
}

/**
 * Drafts (spec 5.5): local rows Meta has never seen. Create, autosave with
 * optimistic concurrency, and the local delete.
 *
 * Autosave is ONE conditional UPDATE (`… AND draft_version = $v`). Two saves
 * of the same version cannot both win: the database serialises the row
 * update, and the second one matches no row. There is no read-then-write
 * window to race through.
 */
@Injectable()
export class TemplateDraftsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly wabas: WabaResolver,
    private readonly events: TemplateEventsService,
    private readonly names: TemplateNamesService,
    private readonly reads: TemplateReadService,
  ) {}

  async create(
    workspaceId: string,
    userId: string,
    dto: CreateDraftDto,
    viewer: Viewer,
  ): Promise<TemplateLanguageDetail> {
    const spec = shapedSpec(dto.spec);
    // WABA_NOT_FOUND / NO_ACTIVE_CHANNEL propagate: a draft hangs off the
    // WABA's acting channel (spec 5.1).
    const acting = await this.wabas.resolveActing(workspaceId, dto.wabaId);
    const now = new Date();

    const row: NewWhatsAppMessageTemplate = {
      workspaceId,
      channelId: acting.channelId,
      wabaId: dto.wabaId,
      metaTemplateId: null,
      // Kept exactly as typed: submit and adoption compare names as raw strings.
      name: dto.name,
      language: toMetaLanguage(dto.language),
      title: dto.title,
      status: 'DRAFT',
      ...specColumns(spec),
      draftVersion: 0,
      createdByUserId: userId,
      lastEditedByUserId: userId,
      lastEditedAt: now,
      origin: dto.origin
        ? {
            kind: 'inbox_reply',
            threadKey: dto.origin.threadKey,
            inboxItemId: dto.origin.inboxItemId ?? null,
            contactName: dto.origin.contactName,
          }
        : null,
    };

    const id = await this.db.transaction(async (tx) => {
      const [inserted] = await tx.insert(t).values(row).returning({ id: t.id });
      await this.events.record(tx, {
        templateId: inserted.id,
        workspaceId,
        type: 'draft_created',
        data: { via: 'new' },
        actorUserId: userId,
      });
      return inserted.id;
    });

    return this.reads.getLanguageDetail(workspaceId, id, viewer);
  }

  /**
   * The autosave. No event: it fires every few seconds, and the History shows
   * the synthetic "Draft saved" from `last_edited_at` instead.
   */
  async update(
    workspaceId: string,
    userId: string,
    id: string,
    dto: UpdateDraftDto,
  ): Promise<{ draftVersion: number; lastEditedAt: string }> {
    const spec = dto.spec === undefined ? undefined : shapedSpec(dto.spec);
    const language =
      dto.language === undefined ? undefined : toMetaLanguage(dto.language);

    if (dto.name !== undefined || language !== undefined) {
      await this.refuseLockedName(workspaceId, id, dto.name, language);
    }

    const now = new Date();
    const [saved] = await this.db
      .update(t)
      .set({
        ...(dto.title !== undefined && { title: dto.title }),
        ...(dto.name !== undefined && { name: dto.name }),
        ...(language !== undefined && { language }),
        ...(spec !== undefined && specColumns(spec)),
        lastEditedAt: now,
        lastEditedByUserId: userId,
        updatedAt: now,
        draftVersion: sql`${t.draftVersion} + 1`,
      })
      .where(
        and(
          eq(t.id, id),
          eq(t.workspaceId, workspaceId),
          eq(t.status, 'DRAFT'),
          eq(t.draftVersion, dto.draftVersion),
        ),
      )
      .returning({
        draftVersion: t.draftVersion,
        lastEditedAt: t.lastEditedAt,
      });

    if (!saved) throw await this.whyNotSaved(workspaceId, id);
    return {
      draftVersion: saved.draftVersion,
      lastEditedAt: (saved.lastEditedAt ?? now).toISOString(),
    };
  }

  /**
   * Deletes a draft locally (Meta never saw it; its events cascade). A row
   * that stopped being a draft meanwhile (a submit started) is NOT_A_DRAFT,
   * decided by the same statement that deletes.
   */
  async deleteDraft(workspaceId: string, id: string): Promise<void> {
    const deleted = await this.db
      .delete(t)
      .where(
        and(
          eq(t.id, id),
          eq(t.workspaceId, workspaceId),
          eq(t.status, 'DRAFT'),
        ),
      )
      .returning({ id: t.id });
    if (deleted.length > 0) return;
    await this.reads.findRowInWorkspace(workspaceId, id); // TEMPLATE_NOT_FOUND
    throw templateError('NOT_A_DRAFT');
  }

  /** An Add-language draft keeps its group's name and its language (spec 5.5). */
  private async refuseLockedName(
    workspaceId: string,
    id: string,
    name: string | undefined,
    language: string | undefined,
  ): Promise<void> {
    const row = await this.reads.findRowInWorkspace(workspaceId, id);
    // A row that is no longer a draft fails the UPDATE, which says why.
    if (row.status !== 'DRAFT') return;
    const issues: TemplateIssue[] = [];
    if (name !== undefined && name !== row.name)
      issues.push({
        path: 'name',
        rule: 'name.locked',
        message: NAME_LOCKED_MESSAGE,
      });
    if (language !== undefined && language !== row.language)
      issues.push({
        path: 'language',
        rule: 'name.locked',
        message: NAME_LOCKED_MESSAGE,
      });
    if (issues.length === 0) return;
    if (await this.names.isAddLanguageDraft(id)) throw validationFailed(issues);
  }

  /** The autosave matched no row: say which of the three reasons it was. */
  private async whyNotSaved(workspaceId: string, id: string): Promise<Error> {
    const row = await this.reads
      .findRowInWorkspace(workspaceId, id)
      .catch((err: unknown) => err as Error);
    if (row instanceof Error) return row; // TEMPLATE_NOT_FOUND
    if (row.status !== 'DRAFT') return templateError('NOT_A_DRAFT');
    const current = await this.reads.getLanguageDetail(
      workspaceId,
      id,
      MANAGER,
    );
    return templateError('DRAFT_CHANGED', { details: { current } });
  }
}
