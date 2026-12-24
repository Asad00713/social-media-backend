import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { liveWorkspaces } from '../../posts/soft-delete/soft-delete';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import { whatsappWabaStates } from '../../drizzle/schema/whatsapp-template-records.schema';
import { workspace } from '../../drizzle/schema/workspace.schema';
import { usableZone } from '../../email/links/format-when';
import {
  mapMetaWriteError,
  MetaNoAnswerError,
  type MappedWriteError,
} from '../lib/meta-write-error';
import {
  clearsValidity,
  editCountsTowardQuota,
  metaBodyUnchanged,
} from '../lib/edit-diff';
import { formatTemplateDate } from '../lib/template-dates';
import { toMetaLanguage } from '../lib/template-language';
import type { Viewer } from '../lib/template-presenter';
import { computeEditQuota } from '../lib/template-quota';
import { HIDDEN_STATUSES } from '../lib/template-status';
import { planStatusUpdate, type StatusPlan } from '../lib/template-transitions';
import { validateTemplateSpec } from '../lib/whatsapp-template-rules';
import { FIELD_MESSAGE } from '../lib/whatsapp-template-rules-fields';
import { TemplateGraphClient } from '../meta/template-graph.client';
import {
  TemplateWriteRepository,
  type SubmitError,
} from '../repositories/template-write.repository';
import { checkSpecShape } from '../spec/spec-shape';
import {
  compileSpec,
  type MediaHandles,
  type MetaCreateBody,
} from '../spec/whatsapp-template-spec';
import {
  TemplateEventsService,
  type NewTemplateEvent,
} from '../template-events.service';
import { TemplateNamesService } from '../template-names.service';
import { TemplateNotifyService } from '../template-notify.service';
import { TemplateReadService } from '../template-read.service';
import type {
  EditQuota,
  TemplateIssue,
  TemplateLanguageDetail,
} from '../types/template-api.types';
import type { TemplateSpec, TemplateType } from '../types/template-spec.types';
import { WabaResolver } from '../waba-resolver.service';
import {
  templateError,
  validationFailed,
  type TemplateErrorBody,
} from '../whatsapp-template-errors';
import { NAME_LOCK_DAYS, NAME_MAX } from '../whatsapp-template-limits';
import { TemplateMediaService } from './template-media.service';
import { TemplateReadinessService } from './template-readiness.service';

export type SubmitResult =
  | { httpStatus: 200; body: TemplateLanguageDetail }
  | { httpStatus: 202; body: { status: 'SUBMITTING' } };

/** Every write route needs `channels:manage`, so its caller manages. */
const MANAGER: Viewer = { canManage: true };

const DAY_MS = 24 * 60 * 60 * 1000;

/** The types whose §6 rules read what the WABA has set up at Meta. */
const NEEDS_READINESS: readonly TemplateType[] = [
  'CATALOG',
  'FLOW',
  'CALL_PERMISSION',
];

/** NEW copy: an Authentication template whose passcode settings are missing. */
const OTP_MISSING = 'Set up the one-time passcode before submitting.';

/**
 * `POST /:id/edit`: 200 once Meta accepted the edit; 202 with the row as it
 * stands when Meta did not answer (the edit may have applied; the sync and
 * the webhooks settle it).
 */
export interface EditResult {
  httpStatus: 200 | 202;
  body: TemplateLanguageDetail;
}

export interface EditInput {
  /** Shape-checked here (`checkSpecShape`), as drafts are. */
  spec: object;
  ttlSeconds: number | null;
}

/**
 * Meta rows whose Meta body can be edited (spec 5.6.3); APPROVED has a quota.
 * A local-only save (Meta's body unchanged) is allowed on any visible status.
 */
const EDITABLE_STATUSES = ['APPROVED', 'REJECTED', 'PAUSED', 'DISABLED'];

/** Never edited, not even locally: hidden rows. */
const HIDDEN: readonly string[] = HIDDEN_STATUSES;

/** No Meta template yet: drafts are saved by `PATCH /drafts/:id`. */
const NOT_AT_META = ['DRAFT', 'SUBMITTING'];

/** NEW copy (spec 5.6.3): a row we cannot rebuild as a TemplateSpec. */
const EDIT_IN_MANAGER =
  'This kind of template can only be edited in WhatsApp Manager.';

/** NEW copy: the category is locked once submitted (spec 5.6.3). */
const CATEGORY_LOCKED = 'The category can’t be changed after submitting.';

/** NEW copy: the template type is locked once submitted, like the category. */
const TYPE_LOCKED = 'The template type can’t be changed after submitting.';

/** NEW copy: Meta keeps its validity when an edit sends none. */
const TTL_CLEAR = 'Validity can’t be removed yet.';

/**
 * NEW copy: `compileSpec` threw on a spec that passed every check. Neutral on
 * purpose: the cause is ours, and the log carries it.
 */
const NOT_COMPILABLE =
  'This template can’t be sent to Meta as it is. Check its fields and try again.';

/**
 * The `submitted` event: the submitter as actor, at the claim's moment, so it
 * sorts before any move a sync recorded.
 */
function submittedEvent(c: Claimed): NewTemplateEvent {
  return {
    templateId: c.id,
    workspaceId: c.workspaceId,
    type: 'submitted',
    fromStatus: 'DRAFT',
    toStatus: 'SUBMITTING',
    data: { requestedCategory: c.spec.category },
    actorUserId: c.userId,
    createdAt: c.submittedAt,
  };
}

const SUBMITTING: SubmitResult = {
  httpStatus: 202,
  body: { status: 'SUBMITTING' },
};

/** The draft being submitted, as the steps after the claim need it. */
interface Claimed {
  workspaceId: string;
  userId: string;
  id: string;
  wabaId: string;
  name: string;
  language: string;
  spec: TemplateSpec;
  submittedAt: Date;
  counts: WabaCounts;
}

/** The WABA's template count and Meta's cap, as the last sync saw them. */
export interface WabaCounts {
  count: number | null;
  limit: number | null;
}

/** What the §5.0 copy of a Meta refusal needs to know about the template. */
export interface RefusalContext {
  workspaceId: string;
  wabaId: string;
  name: string;
  counts: WabaCounts;
}

/**
 * Meta writes (spec 5.6): submit a draft for review.
 *
 * Every check that needs no Meta call runs before the row is claimed, so a
 * refusal costs Meta nothing and leaves the draft as it was. The claim then
 * commits SUBMITTING before Meta is called. After that:
 * - a definite answer (refusal, failed sample upload) puts the draft back,
 *   with `last_submit_error`;
 * - no answer, or Meta unavailable, leaves SUBMITTING: Meta may have created
 *   the template, and the sync adopts it or reverts it after 10 minutes.
 */
@Injectable()
export class TemplateWritesService {
  private readonly logger = new Logger(TemplateWritesService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly repo: TemplateWriteRepository,
    private readonly reads: TemplateReadService,
    private readonly names: TemplateNamesService,
    private readonly wabas: WabaResolver,
    private readonly events: TemplateEventsService,
    private readonly media: TemplateMediaService,
    private readonly readiness: TemplateReadinessService,
    private readonly graph: TemplateGraphClient,
    private readonly notifier: TemplateNotifyService,
  ) {}

  /** `POST /drafts/:id/submit` (spec 5.6.2). */
  async submit(
    workspaceId: string,
    userId: string,
    id: string,
    draftVersion: number,
  ): Promise<SubmitResult> {
    const row = await this.reads.findRowInWorkspace(workspaceId, id);
    if (row.status !== 'DRAFT') throw templateError('NOT_A_DRAFT');
    if (row.draftVersion !== draftVersion) {
      throw await this.draftChanged(workspaceId, id);
    }

    // Shape first: its `type.pair` would otherwise be reported twice.
    const shape = checkSpecShape(row.spec);
    if (!shape.ok) throw validationFailed(shape.issues);
    const spec = shape.spec;

    const readiness = NEEDS_READINESS.includes(spec.type)
      ? await this.readiness.get(workspaceId, row.wabaId)
      : null;
    const issues: TemplateIssue[] = validateTemplateSpec(spec, { readiness });
    if (issues.length > 0) throw validationFailed(issues);
    if (spec.category === 'AUTHENTICATION' && spec.otp === null) {
      // compileSpec throws on it; it must be a 422, never a 500.
      throw validationFailed([
        { path: 'otp', rule: 'shape', message: OTP_MISSING },
      ]);
    }

    const language = toMetaLanguage(row.language);
    const name = row.name;
    await this.refuseUnavailableName(workspaceId, {
      wabaId: row.wabaId,
      name,
      language,
      excludeId: id,
    });

    // Every media header and card has a sample of ours, before any Meta call.
    // Resolved once: the upload after the claim reuses it.
    const samples = await this.media.resolveSamples(workspaceId, spec);

    const counts = await this.refuseTemplateCap(workspaceId, row.wabaId);

    const acting = await this.wabas.resolveActing(workspaceId, row.wabaId);
    const submittedAt = new Date();
    const claim = await this.repo.claimForSubmit(this.db, {
      id,
      workspaceId,
      draftVersion,
      userId,
      channelId: acting.channelId,
      requestedCategory: spec.category,
      language,
      submittedAt,
    });
    switch (claim) {
      case 'claimed':
        break;
      case 'not_found':
        throw templateError('TEMPLATE_NOT_FOUND');
      case 'not_a_draft':
        throw templateError('NOT_A_DRAFT');
      case 'version_mismatch':
        throw await this.draftChanged(workspaceId, id);
      case 'name_taken':
        throw this.nameTaken(row.wabaId, name);
    }

    const claimed: Claimed = {
      workspaceId,
      userId,
      id,
      wabaId: row.wabaId,
      name,
      language,
      spec,
      submittedAt,
      counts,
    };

    let handles: MediaHandles;
    try {
      handles = await this.media.uploadSamples({
        workspaceId,
        wabaId: row.wabaId,
        accessToken: acting.accessToken,
        spec,
        resolved: samples,
      });
    } catch (err) {
      const error =
        err instanceof HttpException
          ? err
          : templateError('HEADER_UPLOAD_FAILED');
      await this.revert(claimed, error, null);
      throw error;
    }

    let body: MetaCreateBody;
    try {
      body = compileSpec(spec, handles);
    } catch (err) {
      const error = this.compileRefusal(id, spec, err);
      await this.revert(claimed, error, null);
      throw error;
    }

    // The uploads can outlast the sync's 10-minute revert. Restart the clock
    // now; a row already reverted or removed gets no Meta call, which would
    // create a template no row waits for.
    if (!(await this.repo.refreshClaim(this.db, id, new Date()))) {
      throw await this.claimLost(id);
    }

    let created: Awaited<ReturnType<TemplateGraphClient['createTemplate']>>;
    try {
      created = await this.graph.createTemplate(
        acting.accessToken,
        row.wabaId,
        { ...body, name, language },
      );
    } catch (err) {
      return this.createFailed(claimed, err);
    }

    return this.complete(claimed, {
      metaTemplateId: String(created.id),
      status: created.status.trim().toUpperCase() || 'PENDING',
      category: created.category.trim().toUpperCase() || spec.category,
      // What was sent: Marketing never carries a TTL (compileSpec drops it).
      ttlSeconds: body.message_send_ttl_seconds ?? null,
    });
  }

  /**
   * `POST /:id/edit` (spec 5.6.3). Checks, in order: the row is visible and
   * held by Meta, the spec's shape, its category and type, then:
   * - nothing Meta receives changed (`metaBodyUnchanged`): the §6 rules,
   *   then a local save only, on any visible status (PENDING and IN_APPEAL
   *   included). No Meta call, no quota, no status change.
   * - otherwise the status must be one Meta edits (else 409 NOT_EDITABLE),
   *   then the APPROVED edit quota, the §6 rules, a sample for every
   *   media slot; then every sample is uploaded again (`components` is a
   *   full replace, L4), the spec compiled and Meta called. Nothing local
   *   changes before Meta accepts the edit.
   */
  async edit(
    workspaceId: string,
    userId: string,
    id: string,
    input: EditInput,
  ): Promise<EditResult> {
    const row = await this.reads.findRowInWorkspace(workspaceId, id);
    const status = row.status.toUpperCase();
    const notEditable = () =>
      templateError('NOT_EDITABLE', { details: { status } });
    // Hidden rows, and rows Meta does not hold yet, take no edit at all.
    if (HIDDEN.includes(status) || NOT_AT_META.includes(status)) {
      throw notEditable();
    }
    // Meta takes an edit only in these; any other visible status (PENDING,
    // IN_APPEAL, …) can still save Schedura's own fields locally, below.
    const editableAtMeta = EDITABLE_STATUSES.includes(status);
    const metaTemplateId = row.metaTemplateId;
    if (row.templateType === 'OTHER' || row.spec === null || !metaTemplateId) {
      throw editableAtMeta
        ? templateError('NOT_EDITABLE', {
            message: EDIT_IN_MANAGER,
            details: { status },
          })
        : notEditable();
    }

    const shape = checkSpecShape({
      ...input.spec,
      ttlSeconds: input.ttlSeconds,
    });
    if (!shape.ok) throw validationFailed(shape.issues);
    const spec = shape.spec;
    if (spec.category !== row.category) {
      throw validationFailed([
        { path: 'category', rule: 'type.pair', message: CATEGORY_LOCKED },
      ]);
    }
    if (spec.type !== row.templateType) {
      throw validationFailed([
        { path: 'type', rule: 'type.pair', message: TYPE_LOCKED },
      ]);
    }

    // Meta keeps its validity when an edit sends none: refused before the
    // quota and before any Meta call.
    if (clearsValidity(row.spec, spec)) {
      throw validationFailed([
        { path: 'ttlSeconds', rule: 'ttl.clear', message: TTL_CLEAR },
      ]);
    }

    // Only Schedura's own fields changed (fill-from, when-sending, …): Meta
    // already holds this body, so asking it again would spend a review and
    // the quota for nothing.
    // Checked before the status gate: a template in review can still save
    // them (controller ruling).
    if (metaBodyUnchanged(row.spec, spec)) {
      return this.saveLocally(workspaceId, userId, row.id, spec);
    }
    if (!editableAtMeta) throw notEditable();

    // Meta: an edit of only the free passcode fields needs no review and
    // costs no quota. Only APPROVED templates have a quota (§2.1).
    const needsReview = editCountsTowardQuota(row.spec, spec);
    const countsTowardQuota = status === 'APPROVED' && needsReview;
    const now = new Date();
    if (countsTowardQuota) {
      const quota = computeEditQuota(await this.events.editTimes(row.id), now);
      await this.refuseSpentQuota(workspaceId, quota, now);
    }

    const readiness = NEEDS_READINESS.includes(spec.type)
      ? await this.readiness.get(workspaceId, row.wabaId)
      : null;
    const issues: TemplateIssue[] = validateTemplateSpec(spec, { readiness });
    if (issues.length > 0) throw validationFailed(issues);
    if (spec.category === 'AUTHENTICATION' && spec.otp === null) {
      throw validationFailed([
        { path: 'otp', rule: 'shape', message: OTP_MISSING },
      ]);
    }

    // Every media header and card has a sample of ours, before any Meta call.
    // Resolved once: the upload reuses it.
    const samples = await this.media.resolveSamples(workspaceId, spec);

    const acting = await this.wabas.resolveActing(workspaceId, row.wabaId);
    let handles: MediaHandles;
    try {
      handles = await this.media.uploadSamples({
        workspaceId,
        wabaId: row.wabaId,
        accessToken: acting.accessToken,
        spec,
        resolved: samples,
      });
    } catch (err) {
      throw err instanceof HttpException
        ? err
        : templateError('HEADER_UPLOAD_FAILED');
    }

    let body: MetaCreateBody;
    try {
      body = compileSpec(spec, handles);
    } catch (err) {
      throw this.compileRefusal(id, spec, err);
    }
    // compileSpec only carries a TTL when the category takes one and it is
    // set; a null never clears Meta's value.
    const ttl =
      typeof body.message_send_ttl_seconds === 'number'
        ? body.message_send_ttl_seconds
        : undefined;

    try {
      await this.graph.editTemplate(acting.accessToken, metaTemplateId, {
        components: body.components,
        parameter_format: body.parameter_format,
        ...(ttl !== undefined && { message_send_ttl_seconds: ttl }),
      });
    } catch (err) {
      return this.editFailed(workspaceId, row.id, row.name, err);
    }

    const at = new Date();
    // Meta answers an edit with `success` only: in review again, unless
    // nothing Meta reviews changed.
    const plan = needsReview
      ? planStatusUpdate(row, { status: 'PENDING', at })
      : null;
    const stored = await this.db.transaction(async (tx) => {
      // Only over the status read before Meta was called: a webhook or sync
      // that moved it meanwhile keeps its status.
      const result = await this.repo.storeEdited(tx, row.id, row.status, {
        spec,
        parameterFormat: spec.parameterFormat,
        templateType: spec.type,
        ttlSeconds: ttl,
        userId,
        at,
        statusPatch: plan?.patch ?? null,
      });
      if (result.outcome === 'gone') return result;

      const moved = result.outcome === 'status_moved';
      // Recorded either way: Meta accepted the edit, so it counts.
      await this.events.record(tx, {
        templateId: row.id,
        workspaceId,
        type: 'edited',
        fromStatus: row.status,
        toStatus: moved ? result.status : plan ? 'PENDING' : row.status,
        data: { countsTowardQuota },
        actorUserId: userId,
      });
      if (!moved && plan?.event) {
        await this.events.record(tx, {
          ...plan.event,
          templateId: row.id,
          workspaceId,
          actorUserId: userId,
        });
      }
      return result;
    });

    if (stored.outcome === 'gone') {
      // Deleted while Meta took the edit: nothing to store or record.
      this.logger.warn(
        `Template ${id} was deleted before Meta's acceptance of the edit was stored`,
      );
      throw templateError('TEMPLATE_NOT_FOUND');
    }
    if (stored.outcome === 'status_moved') {
      this.logger.warn(
        `Template ${id} moved to ${stored.status} during the edit; its status was kept`,
      );
    }

    return {
      httpStatus: 200,
      body: await this.reads.getLanguageDetail(workspaceId, id, MANAGER),
    };
  }

  /**
   * The claim was reverted (or the row deleted) while the samples uploaded.
   * Nothing was sent to Meta: gone is a 404, a reverted draft the same
   * "try again" the sync recorded on it.
   */
  private async claimLost(id: string): Promise<HttpException> {
    const row = await this.repo.findById(this.db, id);
    if (!row) {
      this.logger.warn(`Template ${id} was deleted before Meta was asked`);
      return templateError('TEMPLATE_NOT_FOUND');
    }
    this.logger.warn(
      `Template ${id} left SUBMITTING before Meta was asked; not sent`,
    );
    return templateError('META_UNAVAILABLE');
  }

  /**
   * A local-only edit: the §6 rules still hold for what is stored (no
   * readiness read: that asks Meta, and nothing Meta reviews changed), then
   * the spec and its editor. No event: History's "Edited and submitted"
   * would say Meta was asked.
   */
  private async saveLocally(
    workspaceId: string,
    userId: string,
    id: string,
    spec: TemplateSpec,
  ): Promise<EditResult> {
    const issues: TemplateIssue[] = validateTemplateSpec(spec, {
      readiness: null,
    });
    if (issues.length > 0) throw validationFailed(issues);

    const saved = await this.repo.storeLocalEdit(this.db, id, {
      spec,
      userId,
      at: new Date(),
    });
    if (!saved) throw templateError('TEMPLATE_NOT_FOUND');
    return {
      httpStatus: 200,
      body: await this.reads.getLanguageDetail(workspaceId, id, MANAGER),
    };
  }

  /**
   * `compileSpec` threw. Only an Authentication template with no passcode
   * settings has a copy of its own; anything else is our bug, logged, and
   * refused with a neutral issue on `spec`. Never a 500.
   */
  private compileRefusal(
    id: string,
    spec: TemplateSpec,
    err: unknown,
  ): HttpException {
    const reason = err instanceof Error ? err.message : String(err);
    if (spec.category === 'AUTHENTICATION' && spec.otp === null) {
      this.logger.warn(`Template ${id} has no passcode settings: ${reason}`);
      return validationFailed([
        { path: 'otp', rule: 'shape', message: OTP_MISSING },
      ]);
    }
    this.logger.error(`Template ${id} could not be compiled: ${reason}`);
    return validationFailed([
      { path: 'spec', rule: 'shape', message: NOT_COMPILABLE },
    ]);
  }

  /** `EDIT_QUOTA_MONTH` first, then `EDIT_QUOTA_DAY`, with the §5.0 copy. */
  private async refuseSpentQuota(
    workspaceId: string,
    quota: EditQuota,
    now: Date,
  ): Promise<void> {
    if (quota.monthLeft > 0 && quota.dayLeft > 0) return;
    const nextEditAt = quota.nextEditAt ?? now.toISOString();
    const at = new Date(nextEditAt);
    const tz = await this.timeZoneOf(workspaceId);
    const sameDay = formatTemplateDate(at, tz, 'date', now) === 'Today';
    if (quota.monthLeft === 0) {
      throw templateError('EDIT_QUOTA_MONTH', {
        // "after Today." reads wrong: the time, when it is today.
        params: {
          date: formatTemplateDate(at, tz, sameDay ? 'time' : 'date', now),
        },
        details: { nextEditAt },
      });
    }
    throw templateError('EDIT_QUOTA_DAY', {
      // Up to 24 h ahead: tomorrow's time carries its day.
      params: {
        time: formatTemplateDate(at, tz, sameDay ? 'time' : 'datetime', now),
      },
      details: { nextEditAt },
    });
  }

  /**
   * The edit call failed. No answer, or Meta unavailable: the edit may have
   * applied, so nothing is recorded and the answer is 202 with the row as it
   * stands (the webhook and the sync settle it). A definite refusal: only
   * `last_submit_error` changes, and the mapped error is thrown.
   */
  private async editFailed(
    workspaceId: string,
    id: string,
    name: string,
    err: unknown,
  ): Promise<EditResult> {
    const mapped =
      err instanceof MetaNoAnswerError
        ? null
        : mapMetaWriteError(err, { name });
    if (mapped === null || mapped.code === 'META_UNAVAILABLE') {
      this.logger.warn(
        `Template ${id}: no answer to the edit ${mapped ? JSON.stringify(mapped.log) : ''}; left as it was`,
      );
      return {
        httpStatus: 202,
        body: await this.reads.getLanguageDetail(workspaceId, id, MANAGER),
      };
    }

    const body = mapped.error.getResponse() as TemplateErrorBody;
    try {
      await this.repo.setLastSubmitError(this.db, id, {
        code: body.code,
        message: body.message,
        metaCode: mapped.log.metaCode,
        metaSubcode: mapped.log.subcode,
        at: new Date().toISOString(),
      });
    } catch (e) {
      this.logger.error(
        `Template ${id}: could not record the refused edit ${body.code}: ${(e as Error).name}`,
      );
    }
    throw mapped.error;
  }

  // ------------------------------------------------------------ outcomes

  /** Meta created it: store its answer, record History, then notify. */
  private async complete(
    c: Claimed,
    meta: {
      metaTemplateId: string;
      status: string;
      category: string;
      ttlSeconds: number | null;
    },
  ): Promise<SubmitResult> {
    const now = new Date();
    let plan: StatusPlan | null = null;

    const result = await this.db.transaction(async (tx) => {
      const stored = await this.repo.storeSubmitted(tx, c.id, {
        metaTemplateId: meta.metaTemplateId,
        status: meta.status,
        category: meta.category,
        parameterFormat: c.spec.parameterFormat,
        ttlSeconds: meta.ttlSeconds,
        spec: c.spec,
        templateType: c.spec.type,
      });
      if (stored === 'gone') return stored;

      await this.events.record(tx, submittedEvent(c));
      if (stored === 'stored') {
        plan = planStatusUpdate(
          {
            status: 'SUBMITTING',
            category: c.spec.category,
            requestedCategory: c.spec.category,
            firstApprovedAt: null,
          },
          { status: meta.status, category: meta.category, at: now },
        );
        if (plan.event) {
          await this.events.record(tx, {
            ...plan.event,
            templateId: c.id,
            workspaceId: c.workspaceId,
          });
        }
      }
      return stored;
    });

    if (result === 'gone') {
      this.logger.warn(
        `Template ${c.id} left SUBMITTING before Meta's answer was stored (Meta id ${meta.metaTemplateId})`,
      );
    }

    // After the commit only: a bell for a write that rolled back would lie.
    const notify = (plan as StatusPlan | null)?.notify ?? null;
    if (notify) {
      const row = await this.repo.findById(this.db, c.id);
      if (row) await this.notifier.notify(row, notify);
    }

    return {
      httpStatus: 200,
      body: await this.reads.getLanguageDetail(c.workspaceId, c.id, MANAGER),
    };
  }

  /**
   * The create failed. No answer, or Meta unavailable: the row stays
   * SUBMITTING (Meta may hold the template; the sync decides) and the answer
   * is 202. A definite refusal: back to DRAFT with the §5.0 error.
   */
  private async createFailed(c: Claimed, err: unknown): Promise<SubmitResult> {
    if (err instanceof MetaNoAnswerError) {
      this.logger.warn(
        `Template ${c.id}: Meta did not answer the create; left SUBMITTING`,
      );
      await this.recordSubmitted(c);
      return SUBMITTING;
    }
    const mapped = mapMetaWriteError(err, {
      name: c.name,
      count: c.counts.count,
      limit: c.counts.limit,
    });
    if (mapped.code === 'META_UNAVAILABLE') {
      this.logger.warn(
        `Template ${c.id}: Meta unavailable on create ${JSON.stringify(mapped.log)}; left SUBMITTING`,
      );
      await this.recordSubmitted(c);
      return SUBMITTING;
    }

    const now = new Date();
    const lockedUntil = new Date(now.getTime() + NAME_LOCK_DAYS * DAY_MS);
    const error = await this.refusalCopy(c, mapped, lockedUntil, now);
    await this.revert(c, error, mapped, lockedUntil);
    throw error;
  }

  /**
   * The 202 path: the row stays SUBMITTING and a sync settles it, but who
   * submitted it, and when, is known now. Without this History would lose
   * "Submitted by". A failed write is logged; the answer is still 202.
   */
  private async recordSubmitted(c: Claimed): Promise<void> {
    try {
      await this.events.record(this.db, submittedEvent(c));
    } catch (err) {
      this.logger.error(
        `Template ${c.id}: could not record the submit: ${(err as Error).name}`,
      );
    }
  }

  /**
   * The §5.0 copy, rebuilt from the code: the mapper's text has no dates,
   * counts or group key, and is only the fallback. Shared with library use.
   */
  async refusalCopy(
    c: RefusalContext,
    mapped: MappedWriteError,
    lockedUntil: Date,
    now: Date,
  ): Promise<HttpException> {
    switch (mapped.code) {
      case 'NAME_TAKEN':
        return this.nameTaken(c.wabaId, c.name);
      case 'NAME_LOCKED':
        return this.nameLocked(c.workspaceId, c.name, lockedUntil, now);
      case 'TEMPLATE_LIMIT_REACHED':
        return c.counts.count !== null && c.counts.limit !== null
          ? templateError('TEMPLATE_LIMIT_REACHED', {
              params: { count: c.counts.count, limit: c.counts.limit },
              details: { count: c.counts.count, limit: c.counts.limit },
            })
          : mapped.error;
      default:
        return mapped.error;
    }
  }

  /**
   * SUBMITTING → DRAFT with `last_submit_error`, and Meta's name lock when
   * the refusal says the name is locked, in one transaction.
   */
  private async revert(
    c: Claimed,
    error: HttpException,
    mapped: MappedWriteError | null,
    lockedUntil?: Date,
  ): Promise<void> {
    const body = error.getResponse() as TemplateErrorBody;
    const lastSubmitError: SubmitError = {
      code: body.code ?? 'HEADER_UPLOAD_FAILED',
      message: body.message,
      metaCode: mapped?.log.metaCode ?? null,
      metaSubcode: mapped?.log.subcode ?? null,
      at: new Date().toISOString(),
    };
    try {
      await this.db.transaction(async (tx) => {
        await this.repo.revertToDraft(tx, c.id, lastSubmitError);
        if (mapped?.lockName && lockedUntil) {
          await this.names.addLock(tx, {
            wabaId: c.wabaId,
            name: c.name,
            language: c.language,
            lockedUntil,
            source: 'meta_refused',
          });
        }
      });
    } catch (err) {
      // The refusal still reaches the person; the sync reverts the row later.
      this.logger.error(
        `Template ${c.id}: could not put the draft back after ${lastSubmitError.code}: ${(err as Error).name}`,
      );
    }
  }

  // ------------------------------------------------------------- checks

  /**
   * `locked` / `taken` / `invalid` are refused before Meta is asked. Shared
   * with library use, which has no row yet (no `excludeId`).
   */
  async refuseUnavailableName(
    workspaceId: string,
    q: { wabaId: string; name: string; language: string; excludeId?: string },
  ): Promise<void> {
    const result = await this.names.check(workspaceId, q);
    switch (result.state) {
      case 'available':
        return;
      case 'invalid': {
        const rule = q.name.length > NAME_MAX ? 'name.length' : 'name.pattern';
        throw validationFailed([
          { path: 'name', rule, message: FIELD_MESSAGE[rule] },
        ]);
      }
      case 'locked':
        throw await this.nameLocked(
          workspaceId,
          q.name,
          new Date(result.lockedUntil ?? Date.now()),
          new Date(),
        );
      case 'taken':
        throw this.nameTaken(q.wabaId, q.name, result.taken?.groupKey);
    }
  }

  nameTaken(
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
    now: Date,
  ): Promise<HttpException> {
    const date = formatTemplateDate(
      lockedUntil,
      await this.timeZoneOf(workspaceId),
      'date',
      now,
    );
    return templateError('NAME_LOCKED', {
      params: { name, date },
      details: { lockedUntil: lockedUntil.toISOString() },
    });
  }

  private async draftChanged(
    workspaceId: string,
    id: string,
  ): Promise<HttpException> {
    const current = await this.reads.getLanguageDetail(
      workspaceId,
      id,
      MANAGER,
    );
    return templateError('DRAFT_CHANGED', { details: { current } });
  }

  /**
   * 409 `TEMPLATE_LIMIT_REACHED` when the WABA is at Meta's cap, as the last
   * sync saw it (unknown counts never refuse). Answers the counts, for the
   * copy of a later Meta refusal. Shared with library use.
   */
  async refuseTemplateCap(
    workspaceId: string,
    wabaId: string,
  ): Promise<WabaCounts> {
    const counts = await this.wabaCounts(workspaceId, wabaId);
    if (
      counts.count !== null &&
      counts.limit !== null &&
      counts.count >= counts.limit
    ) {
      throw templateError('TEMPLATE_LIMIT_REACHED', {
        params: { count: counts.count, limit: counts.limit },
        details: { count: counts.count, limit: counts.limit },
      });
    }
    return counts;
  }

  /** The WABA's template count and Meta's cap, as the last sync saw them. */
  private async wabaCounts(
    workspaceId: string,
    wabaId: string,
  ): Promise<WabaCounts> {
    const [state] = await this.db
      .select({
        count: whatsappWabaStates.templateCount,
        limit: whatsappWabaStates.templateLimit,
      })
      .from(whatsappWabaStates)
      .where(
        and(
          eq(whatsappWabaStates.workspaceId, workspaceId),
          eq(whatsappWabaStates.wabaId, wabaId),
        ),
      )
      .limit(1);
    return { count: state?.count ?? null, limit: state?.limit ?? null };
  }

  private async timeZoneOf(workspaceId: string): Promise<string> {
    const [row] = await this.db
      .select({ timezone: workspace.timezone })
      .from(workspace)
      .where(and(eq(workspace.id, workspaceId), liveWorkspaces()))
      .limit(1);
    return usableZone(row?.timezone ?? 'UTC');
  }
}
