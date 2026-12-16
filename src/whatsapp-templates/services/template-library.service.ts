import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import type { WhatsAppTemplateComponent } from '../../drizzle/schema/whatsapp-templates.schema';
import type {
  LibraryButtonInputDto,
  UseLibraryTemplateDto,
} from '../dto/use-library-template.dto';
import {
  libraryCategoryOf,
  libraryListItem,
  readLibraryItem,
  toMetaButtonInputs,
  type LibraryCategory,
  type LibraryListItem,
  type LibraryUseButtonInput,
} from '../lib/library-template';
import {
  mapMetaWriteError,
  MetaNoAnswerError,
  type MappedWriteError,
} from '../lib/meta-write-error';
import { toMetaLanguage } from '../lib/template-language';
import type { Viewer } from '../lib/template-presenter';
import { planStatusUpdate, type StatusPlan } from '../lib/template-transitions';
import { TemplateGraphClient } from '../meta/template-graph.client';
import { TemplateWriteRepository } from '../repositories/template-write.repository';
import { parseComponents } from '../spec/whatsapp-template-spec';
import {
  TemplateEventsService,
  type NewTemplateEvent,
} from '../template-events.service';
import { TemplateNamesService } from '../template-names.service';
import { TemplateNotifyService } from '../template-notify.service';
import { TemplateReadService } from '../template-read.service';
import type { TemplateLanguageDetail } from '../types/template-api.types';
import type {
  ParameterFormat,
  TemplateSpec,
  TemplateType,
} from '../types/template-spec.types';
import { WabaResolver } from '../waba-resolver.service';
import { NAME_LOCK_DAYS } from '../whatsapp-template-limits';
import {
  TemplateWritesService,
  type RefusalContext,
} from './template-writes.service';

/** Meta's library, one page at a time (spec 5.13). */
export const LIBRARY_PAGE_SIZE = 24;

/** Both library routes need `channels:manage`, so their caller manages. */
const MANAGER: Viewer = { canManage: true };

const DAY_MS = 24 * 60 * 60 * 1000;

export interface LibraryBrowseQuery {
  wabaId: string;
  category: LibraryCategory;
  language?: string;
  search?: string;
  /** Meta's topic enum, passed through (reconcile #32). */
  topic?: string;
  after?: string;
}

export interface LibraryPage {
  items: LibraryListItem[];
  /** Meta's `summary.total_count` when it sends one (L14). */
  total: number | null;
  after: string | null;
}

/**
 * `POST /library/use`: 201 with the new row once Meta answered; 202 with the
 * row as it stands (SUBMITTING) when Meta did not (reconcile #34): the sync
 * adopts it, or reverts it after 10 minutes.
 */
export interface LibraryUseResult {
  httpStatus: 201 | 202;
  body: TemplateLanguageDetail;
}

/** The row a library use claimed, as the steps after the claim need it. */
interface UseClaim extends RefusalContext {
  id: string;
  userId: string;
  language: string;
  category: LibraryCategory;
  libraryTemplateName: string;
  submittedAt: Date;
}

/** What Meta's row read back gave; all null when the read failed. */
interface ReadBack {
  components: WhatsAppTemplateComponent[];
  spec: TemplateSpec | null;
  templateType: TemplateType;
  parameterFormat: ParameterFormat | null;
  ttlSeconds: number | null;
}

/**
 * Meta's template library (spec 5.13): browse it, and use an item unchanged,
 * which creates a Meta template straight away (often APPROVED at once).
 * "Customise" is not here: the FE posts the item's `spec` to `POST /drafts`.
 *
 * Use follows submit: every check that needs no Meta call runs first; the row
 * is claimed SUBMITTING before Meta is called; a definite refusal removes the
 * claim (nothing of the attempt stays, save Meta's name lock); no answer
 * leaves it SUBMITTING for the sync to settle.
 */
@Injectable()
export class TemplateLibraryService {
  private readonly logger = new Logger(TemplateLibraryService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly repo: TemplateWriteRepository,
    private readonly reads: TemplateReadService,
    private readonly names: TemplateNamesService,
    private readonly wabas: WabaResolver,
    private readonly events: TemplateEventsService,
    private readonly graph: TemplateGraphClient,
    private readonly notifier: TemplateNotifyService,
    private readonly writes: TemplateWritesService,
  ) {}

  /**
   * `GET /library`: one page of Meta's library with the acting token. Items
   * of the other category are dropped; one Meta cannot read is skipped.
   */
  async browse(
    workspaceId: string,
    q: LibraryBrowseQuery,
  ): Promise<LibraryPage> {
    const acting = await this.wabas.resolveActing(workspaceId, q.wabaId);
    let page: Awaited<ReturnType<TemplateGraphClient['listLibrary']>>;
    try {
      page = await this.graph.listLibrary(acting.accessToken, {
        search: q.search,
        topic: q.topic,
        language: q.language,
        after: q.after,
        limit: LIBRARY_PAGE_SIZE,
      });
    } catch (err) {
      throw mapMetaWriteError(err, { name: '' }).error;
    }

    const items: LibraryListItem[] = [];
    for (const raw of page.data) {
      const item = readLibraryItem(raw);
      if (item === null || libraryCategoryOf(item) !== q.category) continue;
      try {
        items.push(libraryListItem(item));
      } catch (err) {
        // One odd item never fails the page.
        this.logger.warn(
          `Library item ${item.name} skipped: ${(err as Error).message}`,
        );
      }
    }
    return { items, total: page.total, after: page.after };
  }

  /** `POST /library/use` (spec 5.13). */
  async use(
    workspaceId: string,
    userId: string,
    b: UseLibraryTemplateDto,
  ): Promise<LibraryUseResult> {
    const language = toMetaLanguage(b.language);
    const name = b.name;
    await this.writes.refuseUnavailableName(workspaceId, {
      wabaId: b.wabaId,
      name,
      language,
    });
    const counts = await this.writes.refuseTemplateCap(workspaceId, b.wabaId);
    const acting = await this.wabas.resolveActing(workspaceId, b.wabaId);

    const submittedAt = new Date();
    const claim = await this.repo.insertLibraryClaim(this.db, {
      workspaceId,
      channelId: acting.channelId,
      wabaId: b.wabaId,
      name,
      language,
      category: b.category,
      templateType: b.category === 'AUTHENTICATION' ? 'OTP' : 'DEFAULT',
      libraryTemplateName: b.libraryTemplateName,
      userId,
      submittedAt,
    });
    if (claim === 'name_taken') throw this.writes.nameTaken(b.wabaId, name);

    const c: UseClaim = {
      id: claim.id,
      workspaceId,
      userId,
      wabaId: b.wabaId,
      name,
      language,
      category: b.category,
      libraryTemplateName: b.libraryTemplateName,
      submittedAt,
      counts,
    };

    const inputs = toMetaButtonInputs(useInputsOf(b.buttonInputs ?? []));
    let created: Awaited<ReturnType<TemplateGraphClient['createFromLibrary']>>;
    try {
      created = await this.graph.createFromLibrary(
        acting.accessToken,
        b.wabaId,
        {
          name,
          language,
          category: b.category,
          library_template_name: b.libraryTemplateName,
          ...(inputs.length > 0 && { library_template_button_inputs: inputs }),
        },
      );
    } catch (err) {
      return this.useFailed(c, err);
    }

    const metaTemplateId = String(created.id);
    const readBack = await this.readBack(acting.accessToken, metaTemplateId, c);
    return this.complete(c, {
      metaTemplateId,
      status: created.status.trim().toUpperCase() || 'PENDING',
      category: created.category.trim().toUpperCase() || b.category,
      readBack,
    });
  }

  /**
   * Meta's row as created, best-effort: its components and our spec parsed
   * from them. A failed read leaves `components: []` and no spec; the next
   * sync fills both.
   */
  private async readBack(
    token: string,
    metaTemplateId: string,
    c: UseClaim,
  ): Promise<ReadBack> {
    try {
      const row = await this.graph.getTemplate(token, metaTemplateId);
      const parsed = parseComponents({
        category: row.category,
        parameter_format: row.parameter_format ?? null,
        components: row.components,
        message_send_ttl_seconds: row.message_send_ttl_seconds ?? null,
      });
      return {
        components: row.components as WhatsAppTemplateComponent[],
        spec: parsed.spec,
        templateType: parsed.type,
        parameterFormat: parsed.spec?.parameterFormat ?? null,
        ttlSeconds: row.message_send_ttl_seconds ?? null,
      };
    } catch (err) {
      this.logger.warn(
        `Template ${c.id}: Meta's library template ${metaTemplateId} could not be read back (${(err as Error).name}); the sync fills it`,
      );
      return {
        components: [],
        spec: null,
        templateType: c.category === 'AUTHENTICATION' ? 'OTP' : 'DEFAULT',
        parameterFormat: null,
        ttlSeconds: null,
      };
    }
  }

  /** Meta created it: store its answer, record History, then notify. */
  private async complete(
    c: UseClaim,
    meta: {
      metaTemplateId: string;
      status: string;
      category: string;
      readBack: ReadBack;
    },
  ): Promise<LibraryUseResult> {
    const now = new Date();
    let plan: StatusPlan | null = null;

    const result = await this.db.transaction(async (tx) => {
      const stored = await this.repo.storeSubmitted(tx, c.id, {
        metaTemplateId: meta.metaTemplateId,
        status: meta.status,
        category: meta.category,
        parameterFormat: meta.readBack.parameterFormat,
        ttlSeconds: meta.readBack.ttlSeconds,
        spec: meta.readBack.spec,
        templateType: meta.readBack.templateType,
        components: meta.readBack.components,
      });
      if (stored === 'gone') return stored;

      await this.events.record(tx, submittedEvent(c));
      if (stored === 'stored') {
        plan = planStatusUpdate(
          {
            status: 'SUBMITTING',
            category: c.category,
            requestedCategory: c.category,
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
      // Removed or reverted between the create and this write: Meta holds
      // it, and the next sync brings it back.
      this.logger.warn(
        `Template ${c.id} left SUBMITTING before Meta's library answer was stored (Meta id ${meta.metaTemplateId})`,
      );
    }

    // After the commit only: a bell for a write that rolled back would lie.
    const notify = (plan as StatusPlan | null)?.notify ?? null;
    if (notify) {
      const row = await this.repo.findById(this.db, c.id);
      if (row) await this.notifier.notify(row, notify);
    }

    return {
      httpStatus: 201,
      body: await this.reads.getLanguageDetail(c.workspaceId, c.id, MANAGER),
    };
  }

  /**
   * The create failed. No answer, or Meta unavailable: the claim stays
   * SUBMITTING (Meta may hold the template; the sync decides) and the answer
   * is 202 with the row. A definite refusal: the claim goes, Meta's name lock
   * is kept when the refusal says the name is locked, and the §5.0 error is
   * thrown.
   */
  private async useFailed(
    c: UseClaim,
    err: unknown,
  ): Promise<LibraryUseResult> {
    const mapped: MappedWriteError | null =
      err instanceof MetaNoAnswerError
        ? null
        : mapMetaWriteError(err, {
            name: c.name,
            count: c.counts.count,
            limit: c.counts.limit,
          });
    if (mapped === null || mapped.code === 'META_UNAVAILABLE') {
      this.logger.warn(
        `Template ${c.id}: no answer to the library use${mapped ? ` ${JSON.stringify(mapped.log)}` : ''}; left SUBMITTING`,
      );
      await this.recordSubmitted(c);
      return {
        httpStatus: 202,
        body: await this.reads.getLanguageDetail(c.workspaceId, c.id, MANAGER),
      };
    }

    const now = new Date();
    const lockedUntil = new Date(now.getTime() + NAME_LOCK_DAYS * DAY_MS);
    const error = await this.writes.refusalCopy(c, mapped, lockedUntil, now);
    await this.dropClaim(c, mapped, lockedUntil, error);
    throw error;
  }

  /** The claim goes and, for a locked name, Meta's lock is kept; one transaction. */
  private async dropClaim(
    c: UseClaim,
    mapped: MappedWriteError,
    lockedUntil: Date,
    error: HttpException,
  ): Promise<void> {
    try {
      await this.db.transaction(async (tx) => {
        await this.repo.deleteLibraryClaim(tx, c.id);
        if (mapped.lockName) {
          await this.names.addLock(tx, {
            wabaId: c.wabaId,
            name: c.name,
            language: c.language,
            lockedUntil,
            source: 'meta_refused',
          });
        }
      });
    } catch (e) {
      // The refusal still reaches the person; the sync reverts the claim.
      const code = (error.getResponse() as { code?: string }).code;
      this.logger.error(
        `Template ${c.id}: could not remove the library claim after ${code}: ${(e as Error).name}`,
      );
    }
  }

  /**
   * The 202 path: the row stays SUBMITTING and a sync settles it, but who
   * used the library item, and when, is known now. A failed write is logged;
   * the answer is still 202.
   */
  private async recordSubmitted(c: UseClaim): Promise<void> {
    try {
      await this.events.record(this.db, submittedEvent(c));
    } catch (err) {
      this.logger.error(
        `Template ${c.id}: could not record the library use: ${(err as Error).name}`,
      );
    }
  }
}

/** The validated DTO inputs as the converter's union (reconcile #33). */
function useInputsOf(dtos: LibraryButtonInputDto[]): LibraryUseButtonInput[] {
  return dtos.map(
    (d): LibraryUseButtonInput =>
      d.type === 'URL'
        ? {
            type: 'URL',
            url: {
              baseUrl: d.url?.baseUrl ?? '',
              urlSuffixExample: d.url?.urlSuffixExample ?? null,
            },
          }
        : { type: 'PHONE_NUMBER', phoneNumber: d.phoneNumber ?? '' },
  );
}

/**
 * The `submitted` event of a library use: the person as actor, at the
 * claim's moment. There was no draft before it, so no `fromStatus`.
 */
function submittedEvent(c: UseClaim): NewTemplateEvent {
  return {
    templateId: c.id,
    workspaceId: c.workspaceId,
    type: 'submitted',
    fromStatus: null,
    toStatus: 'SUBMITTING',
    data: {
      requestedCategory: c.category,
      libraryTemplateName: c.libraryTemplateName,
    },
    actorUserId: c.userId,
    createdAt: c.submittedAt,
  };
}
