import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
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
import { formatTemplateDate } from '../lib/template-dates';
import { toMetaLanguage } from '../lib/template-language';
import type { Viewer } from '../lib/template-presenter';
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
import { TemplateEventsService } from '../template-events.service';
import { TemplateNamesService } from '../template-names.service';
import { TemplateNotifyService } from '../template-notify.service';
import { TemplateReadService } from '../template-read.service';
import type {
  TemplateIssue,
  TemplateLanguageDetail,
} from '../types/template-api.types';
import type { TemplateSpec, TemplateType } from '../types/template-spec.types';
import { WabaResolver } from '../waba-resolver.service';
import {
  templateError,
  validationFailed,
  type TemplateErrorBody,
  type TemplateErrorCode,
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

interface WabaCounts {
  count: number | null;
  limit: number | null;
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
    await this.media.resolveSamples(workspaceId, spec);

    const counts = await this.wabaCounts(workspaceId, row.wabaId);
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
      this.logger.warn(
        `Template ${id} could not be compiled: ${(err as Error).message}`,
      );
      const error = validationFailed([
        { path: 'otp', rule: 'shape', message: OTP_MISSING },
      ]);
      await this.revert(claimed, error, null);
      throw error;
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

      // At the claim's moment, so it sorts before any move a sync recorded.
      await this.events.record(tx, {
        templateId: c.id,
        workspaceId: c.workspaceId,
        type: 'submitted',
        fromStatus: 'DRAFT',
        toStatus: 'SUBMITTING',
        data: { requestedCategory: c.spec.category },
        actorUserId: c.userId,
        createdAt: c.submittedAt,
      });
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
      return SUBMITTING;
    }

    const now = new Date();
    const lockedUntil = new Date(now.getTime() + NAME_LOCK_DAYS * DAY_MS);
    const error = await this.exactCopy(c, mapped, lockedUntil, now);
    await this.revert(c, error, mapped, lockedUntil);
    throw error;
  }

  /**
   * The §5.0 copy, rebuilt from the code: the mapper's text has no dates,
   * counts or group key, and is only the fallback.
   */
  private async exactCopy(
    c: Claimed,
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
      code: (body.code ?? 'HEADER_UPLOAD_FAILED') as TemplateErrorCode,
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

  /** `locked` / `taken` / `invalid` are refused before Meta is asked. */
  private async refuseUnavailableName(
    workspaceId: string,
    q: { wabaId: string; name: string; language: string; excludeId: string },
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
      .where(eq(workspace.id, workspaceId))
      .limit(1);
    return usableZone(row?.timezone ?? 'UTC');
  }
}
