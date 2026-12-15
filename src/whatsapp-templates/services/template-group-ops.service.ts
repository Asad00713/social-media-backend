import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import type { WhatsAppMessageTemplate } from '../../drizzle/schema/whatsapp-templates.schema';
import { mapMetaWriteError } from '../lib/meta-write-error';
import { HIDDEN_STATUSES } from '../lib/template-status';
import { TemplateGraphClient } from '../meta/template-graph.client';
import { TemplateWriteRepository } from '../repositories/template-write.repository';
import { TemplateDraftsService } from '../template-drafts.service';
import { TemplateNamesService } from '../template-names.service';
import { TemplateReadService } from '../template-read.service';
import { WabaResolver } from '../waba-resolver.service';
import {
  templateError,
  type TemplateErrorBody,
} from '../whatsapp-template-errors';
import { NAME_LOCK_DAYS } from '../whatsapp-template-limits';

export type DeleteScope = 'language' | 'all';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Hidden rows (Meta deleted them, or is deleting them): never touched again. */
const HIDDEN: readonly string[] = HIDDEN_STATUSES;

const statusOf = (row: WhatsAppMessageTemplate): string =>
  row.status.toUpperCase();

/** A row Meta holds under its own id: deleted there by `?name=&hsm_id=`. */
type AtMeta = WhatsAppMessageTemplate & { metaTemplateId: string };

/**
 * Operations on a template and its languages (spec 5.6.4–5.6.6).
 *
 * Delete is Meta first, local after, one language at a time: every Meta
 * delete names the row's own id (`?name=&hsm_id=`), never the name alone,
 * which would also remove languages this workspace does not hold (another
 * workspace on the same WABA may mirror them). If Meta refuses (or does not
 * answer), the rows it did not delete stay, so the Library never shows a
 * template as gone that Meta still holds. A language that was ever approved
 * leaves a 30-day `deleted_here` name lock, written in the same transaction
 * as the local delete.
 */
@Injectable()
export class TemplateGroupOpsService {
  private readonly logger = new Logger(TemplateGroupOpsService.name);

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
    // Being deleted at Meta (or deleted): not listed, so not there to delete.
    if (HIDDEN.includes(statusOf(row))) {
      throw templateError('TEMPLATE_NOT_FOUND');
    }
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
      await this.deleteLocally({ rows: [row], drafts: [], deletedAtMeta: [] });
      return;
    }
    const acting = await this.wabas.resolveActing(workspaceId, row.wabaId);
    try {
      await this.graph.deleteTemplate(
        acting.accessToken,
        row.wabaId,
        row.name,
        row.metaTemplateId,
      );
    } catch (err) {
      throw mapMetaWriteError(err, { name: row.name }).error;
    }
    await this.deleteLocally({ rows: [row], drafts: [], deletedAtMeta: [row] });
  }

  /**
   * Every language of the template this workspace holds. A language being
   * submitted, or a DISABLED one, refuses the whole delete before Meta is
   * asked. Each language Meta holds is deleted there on its own
   * (`?name=&hsm_id=`); a group of drafts only never calls Meta.
   *
   * Partial failure: the languages Meta deleted go locally (with their
   * locks), the rest stay (drafts included, so the template is still whole
   * enough to retry), and the first failure is thrown with
   * `details.failedLanguages`. Hidden rows (DELETED, PENDING_DELETION) are
   * left alone: a local delete would only let the sync bring them back.
   */
  private async deleteGroup(
    workspaceId: string,
    row: WhatsAppMessageTemplate,
  ): Promise<void> {
    const group = (
      await this.repo.findGroupRows(this.db, workspaceId, row.wabaId, row.name)
    ).filter((r) => !HIDDEN.includes(statusOf(r)));

    // An in-flight submit would land at Meta after the delete (same ruling
    // as a single language): it must finish or revert first.
    if (group.some((r) => statusOf(r) === 'SUBMITTING')) {
      throw templateError('NOT_A_DRAFT');
    }
    const drafts = group.filter((r) => statusOf(r) === 'DRAFT');
    const metaRows = group.filter((r) => statusOf(r) !== 'DRAFT');
    const disabled = metaRows.filter((r) => statusOf(r) === 'DISABLED');
    if (disabled.length > 0) {
      throw templateError('DISABLED_UNDELETABLE', {
        details: { languages: [...new Set(disabled.map((r) => r.language))] },
      });
    }
    const atMeta = metaRows.filter((r): r is AtMeta => !!r.metaTemplateId);
    // A Meta row with no Meta id: nothing to delete there, only locally.
    const localOnly = metaRows.filter((r) => !r.metaTemplateId);

    const deleted: AtMeta[] = [];
    const failed: { row: AtMeta; error: HttpException }[] = [];
    if (atMeta.length > 0) {
      const acting = await this.wabas.resolveActing(workspaceId, row.wabaId);
      for (const r of atMeta) {
        try {
          await this.graph.deleteTemplate(
            acting.accessToken,
            r.wabaId,
            r.name,
            r.metaTemplateId,
          );
          deleted.push(r);
        } catch (err) {
          failed.push({
            row: r,
            error: mapMetaWriteError(err, { name: r.name }).error,
          });
        }
      }
    }

    if (failed.length === 0) {
      await this.deleteLocally({
        rows: [...deleted, ...localOnly],
        drafts,
        deletedAtMeta: deleted,
      });
      return;
    }

    if (deleted.length > 0) {
      await this.deleteLocally({
        rows: deleted,
        drafts: [],
        deletedAtMeta: deleted,
      });
    }
    this.logger.warn(
      `Template ${row.wabaId}:${row.name}: Meta deleted ${deleted.length} of ${atMeta.length} languages`,
    );
    throw this.partialFailure(failed);
  }

  /**
   * The first failure's §5.0 error, with every language Meta did not delete
   * in `details.failedLanguages`.
   */
  private partialFailure(
    failed: { row: AtMeta; error: HttpException }[],
  ): HttpException {
    const first = failed[0].error.getResponse() as TemplateErrorBody;
    return templateError(first.code, {
      message: first.message,
      details: {
        ...first.details,
        failedLanguages: [...new Set(failed.map((f) => f.row.language))],
      },
    });
  }

  /**
   * The rows, the drafts (only while still DRAFT: a submit that claimed one
   * meanwhile keeps it), and one lock per ever-approved language Meta
   * deleted, in one transaction: a lock never outlives a rolled-back delete,
   * nor the reverse.
   */
  private async deleteLocally(o: {
    rows: WhatsAppMessageTemplate[];
    drafts: WhatsAppMessageTemplate[];
    deletedAtMeta: WhatsAppMessageTemplate[];
  }): Promise<void> {
    const lockedUntil = new Date(Date.now() + NAME_LOCK_DAYS * DAY_MS);
    await this.db.transaction(async (tx) => {
      await this.repo.deleteRows(
        tx,
        o.rows.map((r) => r.id),
      );
      await this.repo.deleteDraftRows(
        tx,
        o.drafts.map((r) => r.id),
      );
      for (const r of o.deletedAtMeta) {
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
