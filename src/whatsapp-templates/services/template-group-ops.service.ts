import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { liveWorkspaces } from '../../posts/soft-delete/soft-delete';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import type {
  NewWhatsAppMessageTemplate,
  WhatsAppMessageTemplate,
} from '../../drizzle/schema/whatsapp-templates.schema';
import { workspace } from '../../drizzle/schema/workspace.schema';
import { usableZone } from '../../email/links/format-when';
import { mapMetaWriteError } from '../lib/meta-write-error';
import { formatTemplateDate } from '../lib/template-dates';
import { toMetaLanguage } from '../lib/template-language';
import type { Viewer } from '../lib/template-presenter';
import { ALLOWED_TYPES, HIDDEN_STATUSES } from '../lib/template-status';
import { FIELD_MESSAGE } from '../lib/whatsapp-template-rules-fields';
import { TemplateGraphClient } from '../meta/template-graph.client';
import { TemplateWriteRepository } from '../repositories/template-write.repository';
import { checkSpecShape } from '../spec/spec-shape';
import { emptySpecFor } from '../spec/whatsapp-template-spec';
import { TemplateDraftsService } from '../template-drafts.service';
import { TemplateEventsService } from '../template-events.service';
import { TemplateNamesService } from '../template-names.service';
import { TemplateReadService } from '../template-read.service';
import type { TemplateLanguageDetail } from '../types/template-api.types';
import type { TemplateSpec } from '../types/template-spec.types';
import { WabaResolver } from '../waba-resolver.service';
import {
  templateError,
  validationFailed,
  type TemplateErrorBody,
} from '../whatsapp-template-errors';
import { NAME_LOCK_DAYS, NAME_MAX } from '../whatsapp-template-limits';

export type DeleteScope = 'language' | 'all';

/** `POST /:id/languages` (spec 5.6.5). `language` arrives in Meta's form. */
export interface AddLanguageInput {
  language: string;
  startFrom: 'copy' | 'empty';
}

/** Both routes need `channels:manage`, so the caller manages. */
const MANAGER: Viewer = { canManage: true };

/** NEW copy (spec 5.6.3): a row we cannot rebuild as a TemplateSpec. */
const EDIT_IN_MANAGER =
  'This kind of template can only be edited in WhatsApp Manager.';

/**
 * How many `_copy`, `_copy_2`… names Duplicate tries before it gives up.
 * Each try is a few indexed reads; past this many copies something is off.
 */
const MAX_COPY_TRIES = 50;

/** The `title` column's length. */
const TITLE_MAX = 512;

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
    private readonly events: TemplateEventsService,
  ) {}

  /**
   * `POST /:id/languages` (spec 5.6.5): a new DRAFT of the group in another
   * language, its spec a copy of the source's (`copy`) or the type's empty
   * spec keeping the header's format, "When sending, use" and media sample,
   * and every variable's fill-from (`empty`). The name check runs in
   * add-language mode: only (name, language) must be free.
   */
  async addLanguage(
    workspaceId: string,
    userId: string,
    id: string,
    body: AddLanguageInput,
  ): Promise<TemplateLanguageDetail> {
    const row = await this.reads.findRowInWorkspace(workspaceId, id);
    if (row.name === '') {
      throw validationFailed([
        {
          path: 'name',
          rule: 'name.pattern',
          message: FIELD_MESSAGE['name.pattern'],
        },
      ]);
    }
    const source = this.sourceSpec(row);
    const language = toMetaLanguage(body.language);

    // Any row of the group in that language, drafts and hidden rows too: the
    // unique (name, language) index would refuse its submit anyway.
    const group = await this.repo.findGroupRows(
      this.db,
      workspaceId,
      row.wabaId,
      row.name,
    );
    if (group.some((r) => toMetaLanguage(r.language) === language)) {
      throw this.nameTaken(row.wabaId, row.name);
    }
    const check = await this.names.check(workspaceId, {
      wabaId: row.wabaId,
      name: row.name,
      language,
      addLanguage: true,
    });
    switch (check.state) {
      case 'available':
        break;
      case 'invalid': {
        const rule =
          row.name.length > NAME_MAX ? 'name.length' : 'name.pattern';
        throw validationFailed([
          { path: 'name', rule, message: FIELD_MESSAGE[rule] },
        ]);
      }
      case 'locked':
        throw await this.nameLocked(
          workspaceId,
          row.name,
          new Date(check.lockedUntil ?? Date.now()),
        );
      case 'taken':
        throw this.nameTaken(row.wabaId, row.name, check.taken?.groupKey);
    }

    const spec = body.startFrom === 'copy' ? source : this.emptyFrom(source);
    return this.createDraft(workspaceId, userId, row, {
      name: row.name,
      language,
      title: row.title,
      spec,
      via: 'add_language',
    });
  }

  /**
   * `POST /:id/duplicate` (spec 5.6.6): a new DRAFT from the row's spec, same
   * language, titled "{title or name} copy" and named `{name}_copy`, then
   * `_copy_2`, `_copy_3`… until the name is free (§5.6.1) and no draft of
   * this workspace and WABA has it. A draft with no name yet stays unnamed.
   * Where the row came from (`origin`, the library name) is not copied.
   */
  async duplicate(
    workspaceId: string,
    userId: string,
    id: string,
  ): Promise<TemplateLanguageDetail> {
    const row = await this.reads.findRowInWorkspace(workspaceId, id);
    const spec = this.sourceSpec(row);
    const language = toMetaLanguage(row.language);
    const name =
      row.name === ''
        ? ''
        : await this.freeCopyName(workspaceId, row.wabaId, row.name, language);

    return this.createDraft(workspaceId, userId, row, {
      name,
      language,
      title: copyTitle(row.title, row.name),
      spec,
      via: 'duplicate',
    });
  }

  /** The source row's spec, shape-checked: the copy never stores raw JSON. */
  private sourceSpec(row: WhatsAppMessageTemplate): TemplateSpec {
    if (row.spec === null) {
      throw templateError('NOT_EDITABLE', {
        message: EDIT_IN_MANAGER,
        details: { status: row.status.toUpperCase() },
      });
    }
    const shape = checkSpecShape(row.spec);
    if (!shape.ok) throw validationFailed(shape.issues);
    return shape.spec;
  }

  /**
   * The type's empty spec (only for an allowed category and type), with the
   * source's parameter format, its header's format, "When sending, use" and
   * media sample (a TEXT header's text emptied), and its variables with
   * their fill-from but no sample: retyping `{{k}}` finds them again.
   */
  private emptyFrom(source: TemplateSpec): TemplateSpec {
    if (!ALLOWED_TYPES[source.category]?.includes(source.type)) {
      throw validationFailed([
        {
          path: 'type',
          rule: 'type.pair',
          message: 'This kind of template can’t be started empty.',
        },
      ]);
    }
    const empty = emptySpecFor(source.category, source.type);
    const header =
      source.header?.format === 'TEXT'
        ? { format: 'TEXT' as const, text: '' }
        : source.header;
    return {
      ...empty,
      parameterFormat: source.parameterFormat,
      header,
      variables: source.variables.map((v) => ({ ...v, sample: '' })),
    };
  }

  /** `{name}_copy`, then `_copy_2`, `_copy_3`…, the base cut so it fits. */
  private async freeCopyName(
    workspaceId: string,
    wabaId: string,
    name: string,
    language: string,
  ): Promise<string> {
    for (let n = 1; n <= MAX_COPY_TRIES; n++) {
      const candidate = copyName(name, n);
      const check = await this.names.check(workspaceId, {
        wabaId,
        name: candidate,
        language,
      });
      // `invalid`: the source's own name breaks Meta's pattern; drafts may
      // hold one (submit refuses it), so only the drafts decide.
      if (check.state !== 'available' && check.state !== 'invalid') continue;
      if (
        await this.repo.draftNameExists(this.db, workspaceId, wabaId, candidate)
      ) {
        continue;
      }
      return candidate;
    }
    throw this.nameTaken(wabaId, copyName(name, MAX_COPY_TRIES));
  }

  /**
   * The new DRAFT and its `draft_created` event (`data.via` tells
   * `TemplateNamesService.isAddLanguageDraft` how it was made), in one
   * transaction, on the WABA's acting channel.
   */
  private async createDraft(
    workspaceId: string,
    userId: string,
    source: WhatsAppMessageTemplate,
    d: {
      name: string;
      language: string;
      title: string | null;
      spec: TemplateSpec;
      via: 'add_language' | 'duplicate';
    },
  ): Promise<TemplateLanguageDetail> {
    // WABA_NOT_FOUND / NO_ACTIVE_CHANNEL propagate (spec 5.1).
    const acting = await this.wabas.resolveActing(workspaceId, source.wabaId);
    const now = new Date();
    const row: NewWhatsAppMessageTemplate = {
      workspaceId,
      channelId: acting.channelId,
      wabaId: source.wabaId,
      metaTemplateId: null,
      // Kept exactly as given: submit and adoption compare names as raw strings.
      name: d.name,
      language: d.language,
      title: d.title,
      status: 'DRAFT',
      spec: d.spec,
      category: d.spec.category,
      templateType: d.spec.type,
      parameterFormat: d.spec.parameterFormat,
      draftVersion: 0,
      createdByUserId: userId,
      lastEditedByUserId: userId,
      lastEditedAt: now,
      origin: null,
      libraryTemplateName: null,
    };
    const newId = await this.db.transaction(async (tx) => {
      const inserted = await this.repo.insertDraft(tx, row);
      await this.events.record(tx, {
        templateId: inserted,
        workspaceId,
        type: 'draft_created',
        data: { via: d.via },
        actorUserId: userId,
      });
      return inserted;
    });
    return this.reads.getLanguageDetail(workspaceId, newId, MANAGER);
  }

  private nameTaken(
    wabaId: string,
    name: string,
    groupKey = `${wabaId}:${name}`,
  ): HttpException {
    return templateError('NAME_TAKEN', {
      params: { name },
      details: { groupKey },
    });
  }

  private async nameLocked(
    workspaceId: string,
    name: string,
    lockedUntil: Date,
  ): Promise<HttpException> {
    const [ws] = await this.db
      .select({ timezone: workspace.timezone })
      .from(workspace)
      .where(and(eq(workspace.id, workspaceId), liveWorkspaces()))
      .limit(1);
    const date = formatTemplateDate(
      lockedUntil,
      usableZone(ws?.timezone ?? 'UTC'),
      'date',
      new Date(),
    );
    return templateError('NAME_LOCKED', {
      params: { name, date },
      details: { lockedUntil: lockedUntil.toISOString() },
    });
  }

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
    // The locks first, in language order, then the rows: the sync's delete
    // takes the lock and then the row, so the opposite order here deadlocks
    // (40P01) and the person sees a 500 for a delete Meta already did.
    const toLock = o.deletedAtMeta
      .filter((r) => r.firstApprovedAt !== null)
      .sort((a, b) => a.language.localeCompare(b.language));
    await this.db.transaction(async (tx) => {
      for (const r of toLock) {
        await this.names.addLock(tx, {
          wabaId: r.wabaId,
          name: r.name,
          language: r.language,
          lockedUntil,
          source: 'deleted_here',
        });
      }
      await this.repo.deleteRows(
        tx,
        o.rows.map((r) => r.id),
      );
      await this.repo.deleteDraftRows(
        tx,
        o.drafts.map((r) => r.id),
      );
    });
  }
}

/** `{name}_copy`, `{name}_copy_2`…, the base cut so the result fits Meta's 512. */
export function copyName(name: string, n: number): string {
  const suffix = n === 1 ? '_copy' : `_copy_${n}`;
  return name.slice(0, NAME_MAX - suffix.length) + suffix;
}

/** `{title or name} copy`, within the 512 the title column holds. */
export function copyTitle(title: string | null, name: string): string {
  const from = title || name;
  if (!from) return 'copy';
  return `${from.slice(0, TITLE_MAX - ' copy'.length)} copy`;
}
