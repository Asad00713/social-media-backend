import { Inject, Injectable } from '@nestjs/common';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import type { WhatsAppMessageTemplate } from '../../drizzle/schema/whatsapp-templates.schema';
import { mapMetaWriteError } from '../lib/meta-write-error';
import { TemplateGraphClient } from '../meta/template-graph.client';
import { TemplateWriteRepository } from '../repositories/template-write.repository';
import { TemplateDraftsService } from '../template-drafts.service';
import { TemplateNamesService } from '../template-names.service';
import { TemplateReadService } from '../template-read.service';
import { WabaResolver } from '../waba-resolver.service';
import { templateError } from '../whatsapp-template-errors';
import { NAME_LOCK_DAYS } from '../whatsapp-template-limits';

export type DeleteScope = 'language' | 'all';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Rows Meta never held, or no longer holds: never part of a Meta delete. */
const NOT_AT_META = ['DRAFT', 'SUBMITTING', 'DELETED'];

const statusOf = (row: WhatsAppMessageTemplate): string =>
  row.status.toUpperCase();

/**
 * Operations on a template and its languages (spec 5.6.4–5.6.6).
 *
 * Delete is Meta first, local after: if Meta refuses (or does not answer),
 * its mapped error propagates and nothing local changes, so the Library never
 * shows a template as gone that Meta still holds. A language that was ever
 * approved leaves a 30-day `deleted_here` name lock, written in the same
 * transaction as the local delete.
 */
@Injectable()
export class TemplateGroupOpsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly repo: TemplateWriteRepository,
    private readonly reads: TemplateReadService,
    private readonly drafts: TemplateDraftsService,
    private readonly names: TemplateNamesService,
    private readonly wabas: WabaResolver,
    private readonly graph: TemplateGraphClient,
  ) {}

  /** `DELETE /:id?scope=language|all` (spec 5.6.4). */
  async delete(
    workspaceId: string,
    id: string,
    scope: DeleteScope,
  ): Promise<void> {
    const row = await this.reads.findRowInWorkspace(workspaceId, id);
    // A draft not named yet has no group: it is only itself.
    if (scope === 'all' && row.name !== '') {
      return this.deleteGroup(workspaceId, row);
    }
    return this.deleteLanguage(workspaceId, row);
  }

  /**
   * One language row.
   * - DRAFT: local only; Meta never saw it.
   * - SUBMITTING: NOT_A_DRAFT. The submit must finish (or revert) first;
   *   deleting it now would let the sync re-insert Meta's copy as a new row.
   * - DISABLED: Meta does not allow it (refused before any Meta call).
   * - A Meta row: `DELETE ?name=&hsm_id=`, then the row and its lock.
   */
  private async deleteLanguage(
    workspaceId: string,
    row: WhatsAppMessageTemplate,
  ): Promise<void> {
    const status = statusOf(row);
    if (status === 'DRAFT') {
      // Decided by the statement that deletes: a submit that claimed the row
      // meanwhile makes it NOT_A_DRAFT.
      await this.drafts.deleteDraft(workspaceId, row.id);
      return;
    }
    if (status === 'SUBMITTING') throw templateError('NOT_A_DRAFT');
    if (status === 'DISABLED') {
      throw templateError('DISABLED_UNDELETABLE', {
        details: { languages: [row.language] },
      });
    }

    // A Meta row with no Meta id cannot be addressed there: only the local
    // copy goes, and no lock (Meta deleted nothing).
    if (!row.metaTemplateId) {
      await this.deleteLocally([row], []);
      return;
    }
    await this.deleteAtMeta(
      workspaceId,
      row.wabaId,
      row.name,
      row.metaTemplateId,
    );
    await this.deleteLocally([row], [row]);
  }

  /**
   * Every language of the template, drafts included. A DISABLED language
   * refuses the whole delete before Meta is asked. Meta's rows go with one
   * `DELETE ?name=` (no `hsm_id`); a group of drafts only never calls Meta.
   */
  private async deleteGroup(
    workspaceId: string,
    row: WhatsAppMessageTemplate,
  ): Promise<void> {
    const group = await this.repo.findGroupRows(
      this.db,
      workspaceId,
      row.wabaId,
      row.name,
    );
    // An in-flight submit would land at Meta after the delete (same ruling
    // as a single language): it must finish or revert first.
    if (group.some((r) => statusOf(r) === 'SUBMITTING')) {
      throw templateError('NOT_A_DRAFT');
    }
    const atMeta = group.filter((r) => !NOT_AT_META.includes(statusOf(r)));
    const disabled = atMeta.filter((r) => statusOf(r) === 'DISABLED');
    if (disabled.length > 0) {
      throw templateError('DISABLED_UNDELETABLE', {
        details: { languages: [...new Set(disabled.map((r) => r.language))] },
      });
    }

    if (atMeta.length > 0) {
      await this.deleteAtMeta(workspaceId, row.wabaId, row.name);
    }
    await this.deleteLocally(group, atMeta);
  }

  /** Meta's delete with the WABA's acting token; a failure is mapped (spec 5.11). */
  private async deleteAtMeta(
    workspaceId: string,
    wabaId: string,
    name: string,
    hsmId?: string,
  ): Promise<void> {
    const acting = await this.wabas.resolveActing(workspaceId, wabaId);
    try {
      await this.graph.deleteTemplate(acting.accessToken, wabaId, name, hsmId);
    } catch (err) {
      throw mapMetaWriteError(err, { name }).error;
    }
  }

  /**
   * The rows, and one lock per ever-approved language Meta deleted, in one
   * transaction: a lock never outlives a rolled-back delete, nor the reverse.
   */
  private async deleteLocally(
    rows: WhatsAppMessageTemplate[],
    deletedAtMeta: WhatsAppMessageTemplate[],
  ): Promise<void> {
    const lockedUntil = new Date(Date.now() + NAME_LOCK_DAYS * DAY_MS);
    await this.db.transaction(async (tx) => {
      await this.repo.deleteRows(
        tx,
        rows.map((r) => r.id),
      );
      for (const r of deletedAtMeta) {
        if (r.firstApprovedAt === null) continue;
        await this.names.addLock(tx, {
          wabaId: r.wabaId,
          name: r.name,
          language: r.language,
          lockedUntil,
          source: 'deleted_here',
        });
      }
    });
  }
}
