import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  notInArray,
  or,
} from 'drizzle-orm';
import type { DbTx, DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import {
  WHATSAPP_TEMPLATE_LOCAL_STATUS,
  whatsappMessageTemplates,
  type NewWhatsAppMessageTemplate,
  type WhatsAppMessageTemplate,
  type WhatsAppTemplateCategory,
  type WhatsAppTemplateRowStatus,
} from '../drizzle/schema/whatsapp-templates.schema';
import {
  whatsappTemplateNameLocks,
  whatsappWabaStates,
  type WhatsAppWabaState,
} from '../drizzle/schema/whatsapp-template-records.schema';
import { isMetaGraphError } from '../channels/services/meta-graph';
import {
  TEMPLATE_LIST_FIELDS,
  TEMPLATE_LIST_FIELDS_PHASE1,
  WhatsAppService,
} from '../channels/services/whatsapp.service';
import {
  mapMetaTemplateRow,
  type MappedMetaTemplate,
} from '../channels/services/whatsapp-template.util';
import { reconcileWaba, shouldSyncWaba } from './lib/template-reconcile';
import {
  impliesApproved,
  isLockingStatus,
  planStatusUpdate,
  resolveRejectionReason,
  type StatusPlan,
} from './lib/template-transitions';
import { checkSpecShape } from './spec/spec-shape';
import {
  mergeLocalFields,
  parseComponents,
} from './spec/whatsapp-template-spec';
import type {
  MetaQualityScore,
  TemplateSpec,
  TemplateType,
} from './types/template-spec.types';
import { TEMPLATE_ERRORS } from './whatsapp-template-errors';
import { NAME_LOCK_DAYS } from './whatsapp-template-limits';
import { TemplateEventsService } from './template-events.service';
import { TemplateNamesService } from './template-names.service';
import {
  TemplateNotifyService,
  type TemplateNotifyEvent,
} from './template-notify.service';
import { WabaResolver } from './waba-resolver.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const t = whatsappMessageTemplates;

type WabaSyncState = Pick<
  WhatsAppWabaState,
  'name' | 'lastSyncedAt' | 'lastSyncError'
>;

/** One prepared row write: the columns, and what the status change implies. */
interface PreparedWrite {
  id: string;
  row: MappedMetaTemplate;
  values: Partial<NewWhatsAppMessageTemplate>;
  plan: StatusPlan;
}

/** `name` and codes of an error, for a log line. Never `err.message`: a
 *  Drizzle message embeds query parameters (template names, text), and a
 *  Meta message can echo the template back. A pg code wrapped by Drizzle
 *  sits on `cause`. */
function describeError(err: unknown): string {
  if (isMetaGraphError(err)) {
    return `${err.name} (http ${err.httpStatus}, code ${err.code ?? '-'}, subcode ${err.subcode ?? '-'})`;
  }
  if (err instanceof HttpException) {
    return `${err.name} (http ${err.getStatus()})`;
  }
  if (!(err instanceof Error)) return typeof err;
  const own = (err as { code?: unknown }).code;
  const cause = (err as { cause?: unknown }).cause;
  const code =
    own ??
    (cause && typeof cause === 'object'
      ? (cause as { code?: unknown }).code
      : undefined);
  return typeof code === 'string' || typeof code === 'number'
    ? `${err.name} (code ${code})`
    : err.name;
}

/**
 * The words stored in `last_sync_error` and shown on the sync line. Meta's own
 * user message when it gave one, our §5.0 copy for our own refusals; anything
 * else (a database or code fault) reads as Meta being unreachable, never as
 * its raw message.
 */
function syncErrorMessage(err: unknown): string {
  if (isMetaGraphError(err)) return err.userMessage ?? err.message;
  if (err instanceof HttpException) return err.message;
  return TEMPLATE_ERRORS.META_UNAVAILABLE.message;
}

/** Stored columns the Phase 1 list does not return; the parse keeps them. */
type StoredParseFields = Pick<
  WhatsAppMessageTemplate,
  'parameterFormat' | 'ttlSeconds'
>;

/**
 * Meta's list row → the parse input of `parseComponents`. On the Phase 1
 * fallback Meta was not asked for the format or the TTL: the stored values
 * stand in, so the re-derived spec does not lose its `ttlSeconds`.
 */
function parseInput(row: MappedMetaTemplate, stored: StoredParseFields | null) {
  return {
    category: row.category,
    parameter_format: stored ? stored.parameterFormat : row.parameterFormat,
    components: row.components,
    message_send_ttl_seconds: stored ? stored.ttlSeconds : row.ttlSeconds,
  };
}

/**
 * The template mirror's backstop for missed webhooks (spec 5.8): per WABA,
 * with the WABA's acting channel (spec 5.1). Reconciles only Meta rows; a
 * local row is touched only to adopt a SUBMITTING row Meta now has, or to
 * revert one Meta never got. Never throws: a failed sync is recorded on the
 * WABA's state and the mirror is left as it was.
 *
 * Each update or adoption is planned from the row re-read FOR UPDATE inside
 * the write transaction, and skipped when a webhook wrote it after the list
 * was fetched, so sync and a webhook never record the same move twice.
 */
@Injectable()
export class TemplateSyncService {
  private readonly logger = new Logger(TemplateSyncService.name);
  /** `${workspaceId}:${wabaId}` of every sync running in this process. */
  private readonly inFlight = new Set<string>();

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly wabas: WabaResolver,
    private readonly whatsapp: WhatsAppService,
    private readonly names: TemplateNamesService,
    private readonly events: TemplateEventsService,
    private readonly notifier: TemplateNotifyService,
  ) {}

  isSyncing(workspaceId: string, wabaId: string): boolean {
    return this.inFlight.has(`${workspaceId}:${wabaId}`);
  }

  /** Every WABA of the workspace, one after the other. */
  async syncWorkspace(
    workspaceId: string,
    opts?: { force?: boolean },
  ): Promise<{ synced: number }> {
    let wabas: { wabaId: string }[];
    try {
      wabas = await this.wabas.listWabas(workspaceId);
    } catch (err) {
      this.logger.warn(
        `Template sync could not list the WABAs of workspace ${workspaceId}: ${describeError(err)}`,
      );
      return { synced: 0 };
    }
    let synced = 0;
    for (const { wabaId } of wabas) {
      synced += (await this.syncWaba(workspaceId, wabaId, opts)).synced;
    }
    return { synced };
  }

  async syncWaba(
    workspaceId: string,
    wabaId: string,
    opts?: { force?: boolean },
  ): Promise<{ synced: number; skipped: boolean }> {
    // Claimed before the first await, so a second call can never slip past.
    const key = `${workspaceId}:${wabaId}`;
    if (this.inFlight.has(key)) return { synced: 0, skipped: true };
    this.inFlight.add(key);
    try {
      const now = new Date();
      const force = opts?.force === true;
      let state: WabaSyncState | null = null;
      try {
        state = await this.readState(workspaceId, wabaId);
      } catch (err) {
        this.logger.warn(
          `Template sync could not read the state of WABA ${wabaId} (workspace ${workspaceId}): ${describeError(err)}`,
        );
        return { synced: 0, skipped: false };
      }
      if (!shouldSyncWaba(state, now, force)) {
        return { synced: 0, skipped: true };
      }
      return await this.run(workspaceId, wabaId, state, now, force);
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async run(
    workspaceId: string,
    wabaId: string,
    state: WabaSyncState | null,
    now: Date,
    force: boolean,
  ): Promise<{ synced: number; skipped: boolean }> {
    let toNotify: { id: string; event: TemplateNotifyEvent }[] = [];
    let synced = 0;
    try {
      const acting = await this.wabas.resolveActing(workspaceId, wabaId);
      // A webhook that writes a row after this moment is newer than the list.
      const listedAt = new Date();
      const { list, full } = await this.fetchList(acting.accessToken, wabaId);
      const wabaName =
        state?.name == null || force
          ? await this.fetchWabaName(acting.accessToken, wabaId)
          : null;

      const mapped = list.templates.map((r) => mapMetaTemplateRow(r));
      const complete = (r: MappedMetaTemplate) =>
        Boolean(r.metaTemplateId && r.name && r.language) &&
        Boolean(r.category && r.status);
      const incoming = mapped.filter(complete);
      // A row Meta returned without its key fields is skipped, but it still
      // exists at Meta: its stored copy must not be deleted as "vanished".
      const incompleteIds = new Set(
        mapped.filter((r) => !complete(r)).map((r) => r.metaTemplateId),
      );
      if (incompleteIds.size > 0) {
        this.logger.warn(
          `Template sync skipped ${incompleteIds.size} incomplete Meta row(s) on WABA ${wabaId}`,
        );
      }

      const existing = await this.db
        .select()
        .from(t)
        .where(
          and(
            eq(t.workspaceId, workspaceId),
            eq(t.wabaId, wabaId),
            isNotNull(t.metaTemplateId),
            notInArray(t.status, [...WHATSAPP_TEMPLATE_LOCAL_STATUS]),
          ),
        );
      const submitting = await this.db
        .select()
        .from(t)
        .where(
          and(
            eq(t.workspaceId, workspaceId),
            eq(t.wabaId, wabaId),
            eq(t.status, 'SUBMITTING'),
          ),
        );

      const plan = reconcileWaba({
        existing: existing.map((r) => ({
          id: r.id,
          metaTemplateId: r.metaTemplateId ?? '',
          firstApprovedAt: r.firstApprovedAt,
          name: r.name,
          language: r.language,
        })),
        submitting: submitting.map((r) => ({
          id: r.id,
          name: r.name,
          language: r.language,
          submittedAt: r.submittedAt,
        })),
        incoming,
        now,
      });
      const byId = new Map(
        [...existing, ...submitting].map((r) => [r.id, r] as const),
      );
      const toDelete = plan.toDelete.filter(
        (d) => !incompleteIds.has(byId.get(d.id)?.metaTemplateId ?? ''),
      );
      // Planned inside the transaction, from the row locked there (below).
      const toWrite = [...plan.toUpdate, ...plan.toAdopt];
      const inserts = plan.toInsert.map((row) =>
        this.prepareInsert(
          workspaceId,
          wabaId,
          acting.channelId,
          row,
          full,
          now,
        ),
      );
      const lockedUntil = new Date(now.getTime() + NAME_LOCK_DAYS * DAY_MS);

      const written: PreparedWrite[] = [];
      await this.db.transaction(async (tx) => {
        for (const d of toDelete) {
          // Already DELETED / PENDING_DELETION here: locked when it got there.
          const storedStatus = byId.get(d.id)?.status ?? '';
          if (d.lock && !isLockingStatus(storedStatus)) {
            await this.names.addLock(tx, {
              wabaId,
              name: d.name,
              language: d.language,
              lockedUntil,
              source: 'deleted_elsewhere',
            });
          }
          await tx
            .delete(t)
            .where(and(eq(t.id, d.id), eq(t.workspaceId, workspaceId)));
        }

        // A library use claims its row (spec NULL, library name set) before
        // Meta is asked. With no answer for 10 minutes that row has nothing
        // to open or submit, so it goes, with the name lock for its
        // (WABA, name, language). Every other unanswered SUBMITTING row
        // goes back to a DRAFT. Each statement re-checks the row is still
        // our unanswered SUBMITTING claim of this workspace, so an answer
        // that landed since the read wins.
        const isLibraryClaim = (id: string): boolean => {
          const r = byId.get(id);
          return !!r && r.spec === null && !!r.libraryTemplateName;
        };
        const claimIds = plan.toRevert.filter(isLibraryClaim);
        const revertIds = plan.toRevert.filter((id) => !isLibraryClaim(id));

        if (claimIds.length > 0) {
          const dropped = await tx
            .delete(t)
            .where(
              and(
                inArray(t.id, claimIds),
                eq(t.workspaceId, workspaceId),
                eq(t.wabaId, wabaId),
                eq(t.status, 'SUBMITTING'),
                isNull(t.metaTemplateId),
                isNull(t.spec),
                isNotNull(t.libraryTemplateName),
              ),
            )
            .returning({ name: t.name, language: t.language });
          for (const d of dropped) {
            await tx
              .delete(whatsappTemplateNameLocks)
              .where(
                and(
                  eq(whatsappTemplateNameLocks.wabaId, wabaId),
                  eq(whatsappTemplateNameLocks.name, d.name),
                  eq(whatsappTemplateNameLocks.language, d.language),
                ),
              );
          }
        }

        if (revertIds.length > 0) {
          await tx
            .update(t)
            .set({
              status: 'DRAFT',
              lastSubmitError: {
                code: 'META_UNAVAILABLE',
                message: TEMPLATE_ERRORS.META_UNAVAILABLE.message,
                metaCode: null,
                metaSubcode: null,
                at: now.toISOString(),
              },
              updatedAt: now,
            })
            .where(
              and(
                inArray(t.id, revertIds),
                eq(t.workspaceId, workspaceId),
                // The submit's own answer may have landed since the read.
                eq(t.status, 'SUBMITTING'),
                isNull(t.metaTemplateId),
              ),
            );
        }

        if (toWrite.length > 0) {
          // Re-read every row to update or adopt FOR UPDATE and plan from
          // that, not from the unlocked read above: a webhook that committed
          // in between has already recorded its move, and a planned event
          // from the older read would record it a second time. A webhook
          // that arrives now waits for this commit and then sees the move as
          // done. One statement, in id order, so two syncs lock alike.
          const locked = await tx
            .select()
            .from(t)
            .where(
              and(
                eq(t.workspaceId, workspaceId),
                inArray(
                  t.id,
                  toWrite.map((w) => w.id),
                ),
              ),
            )
            .orderBy(asc(t.id))
            .for('update');
          const lockedById = new Map(locked.map((r) => [r.id, r] as const));
          for (const { id, row } of toWrite) {
            const current = lockedById.get(id);
            if (!current) continue; // deleted since the read
            const w = this.prepareWrite(current, row, full, now);
            const ok = await this.write(
              tx,
              workspaceId,
              wabaId,
              w,
              lockedUntil,
              listedAt,
            );
            if (ok) written.push(w);
          }
        }

        if (inserts.length > 0) {
          await tx.insert(t).values(inserts).onConflictDoNothing();
          // First seen already deleted: its lock starts now, once.
          for (const row of inserts) {
            if (row.firstApprovedAt && isLockingStatus(row.status)) {
              await this.names.addLock(tx, {
                wabaId,
                name: row.name,
                language: row.language,
                lockedUntil,
                source: 'deleted_elsewhere',
              });
            }
          }
        }

        await this.saveState(tx, workspaceId, wabaId, {
          name: wabaName,
          templateCount: full ? list.summary.count : null,
          templateLimit: full ? list.summary.limit : null,
          now,
        });
      });

      toNotify = written.flatMap((w) =>
        w.plan.notify ? [{ id: w.id, event: w.plan.notify }] : [],
      );
      synced = incoming.length;
    } catch (err) {
      this.logger.warn(
        `Template sync failed (workspace ${workspaceId}, WABA ${wabaId}): ${describeError(err)}`,
      );
      await this.recordFailure(workspaceId, wabaId, err, now);
      return { synced: 0, skipped: false };
    }

    // After the commit only: a bell for a change that rolled back would lie.
    await this.notifyAll(toNotify);
    return { synced, skipped: false };
  }

  private async readState(
    workspaceId: string,
    wabaId: string,
  ): Promise<WabaSyncState | null> {
    const [state] = await this.db
      .select({
        name: whatsappWabaStates.name,
        lastSyncedAt: whatsappWabaStates.lastSyncedAt,
        lastSyncError: whatsappWabaStates.lastSyncError,
      })
      .from(whatsappWabaStates)
      .where(
        and(
          eq(whatsappWabaStates.workspaceId, workspaceId),
          eq(whatsappWabaStates.wabaId, wabaId),
        ),
      )
      .limit(1);
    return state ?? null;
  }

  /** The full field set; once, on Graph's "nonexisting field", the Phase 1 set. */
  private async fetchList(
    accessToken: string,
    wabaId: string,
  ): Promise<{
    list: Awaited<ReturnType<WhatsAppService['listMessageTemplates']>>;
    full: boolean;
  }> {
    try {
      const list = await this.whatsapp.listMessageTemplates(
        accessToken,
        wabaId,
        { fields: TEMPLATE_LIST_FIELDS, withSummary: true },
      );
      return { list, full: true };
    } catch (err) {
      if (
        !isMetaGraphError(err) ||
        err.code !== 100 ||
        !/nonexisting field/i.test(err.message)
      ) {
        throw err;
      }
      this.logger.warn(
        `Template list on WABA ${wabaId} refused a field (${err.message}); retrying with the Phase 1 fields`,
      );
      const list = await this.whatsapp.listMessageTemplates(
        accessToken,
        wabaId,
        { fields: TEMPLATE_LIST_FIELDS_PHASE1, withSummary: false },
      );
      return { list, full: false };
    }
  }

  /** The WABA's name; a failure here is logged and never fails the sync. */
  private async fetchWabaName(
    accessToken: string,
    wabaId: string,
  ): Promise<string | null> {
    try {
      return await this.whatsapp.getWabaName(accessToken, wabaId);
    } catch (err) {
      this.logger.warn(
        `Could not read the name of WABA ${wabaId}: ${describeError(err)}`,
      );
      return null;
    }
  }

  /**
   * Re-derive the spec from Meta's components, keeping the stored local
   * choices (spec 5.8). Per row and isolated (ruling): a stored spec that no
   * longer passes the shape check, or a merge that throws, falls back to the
   * fresh parse without local fields, so one bad row never fails the WABA.
   */
  private deriveSpec(
    rowId: string | null,
    row: MappedMetaTemplate,
    previous: unknown,
    stored: StoredParseFields | null = null,
  ): { spec: TemplateSpec | null; templateType: TemplateType } {
    const parsed = parseComponents(parseInput(row, stored));
    const fresh = { spec: parsed.spec, templateType: parsed.type };
    if (parsed.spec === null || previous === null || previous === undefined) {
      return fresh;
    }
    try {
      const shape = checkSpecShape(previous);
      if (!shape.ok) {
        this.logger.warn(
          `Stored spec of template ${rowId} is unreadable; re-derived without its local fields`,
        );
        return fresh;
      }
      return {
        spec: mergeLocalFields(parsed.spec, shape.spec),
        templateType: parsed.type,
      };
    } catch (err) {
      this.logger.warn(
        `Could not keep the local fields of template ${rowId} (${describeError(err)}); re-derived without them`,
      );
      return fresh;
    }
  }

  /**
   * Meta's columns for an existing row. The Phase 1 fallback did not ask for
   * the newer fields, so they are left as stored rather than wiped. A quality
   * score or previous category Meta does not return is not a clear either.
   */
  private metaColumns(
    row: MappedMetaTemplate,
    full: boolean,
    now: Date,
  ): Partial<NewWhatsAppMessageTemplate> {
    const columns: Partial<NewWhatsAppMessageTemplate> = {
      metaTemplateId: row.metaTemplateId,
      name: row.name,
      language: row.language,
      category: row.category as WhatsAppTemplateCategory,
      status: row.status as WhatsAppTemplateRowStatus,
      components: row.components,
      lastSyncedAt: now,
    };
    if (!full) return columns;
    columns.subCategory = row.subCategory;
    columns.parameterFormat = row.parameterFormat;
    columns.ttlSeconds = row.ttlSeconds;
    if (row.qualityScore !== null) {
      columns.qualityScore = row.qualityScore as MetaQualityScore;
      if (row.qualityAt !== null) columns.qualityUpdatedAt = row.qualityAt;
    }
    if (row.previousCategory !== null) {
      columns.previousCategory = row.previousCategory;
    }
    return columns;
  }

  private prepareWrite(
    stored: WhatsAppMessageTemplate,
    row: MappedMetaTemplate,
    full: boolean,
    now: Date,
  ): PreparedWrite {
    // Phase 1: Meta's format and TTL were not asked for; keep the stored ones.
    const derived = this.deriveSpec(
      stored.id,
      row,
      stored.spec,
      full ? null : stored,
    );
    const plan = planStatusUpdate(stored, {
      status: row.status,
      category: row.category,
      // Phase 1 did not ask; a missing reason is "said nothing", not a clear.
      reason: full ? (row.rejectedReason ?? undefined) : undefined,
      at: now,
    });
    return {
      id: stored.id,
      row,
      values: {
        ...this.metaColumns(row, full, now),
        spec: derived.spec,
        templateType: derived.templateType,
        ...plan.patch,
      },
      plan,
    };
  }

  private prepareInsert(
    workspaceId: string,
    wabaId: string,
    channelId: number,
    row: MappedMetaTemplate,
    full: boolean,
    now: Date,
  ): NewWhatsAppMessageTemplate {
    const derived = this.deriveSpec(null, row, null);
    return {
      ...this.metaColumns(row, full, now),
      workspaceId,
      wabaId,
      channelId,
      metaTemplateId: row.metaTemplateId,
      name: row.name,
      language: row.language,
      category: row.category as WhatsAppTemplateCategory,
      status: row.status as WhatsAppTemplateRowStatus,
      spec: derived.spec,
      templateType: derived.templateType,
      rejectionReason: full
        ? (resolveRejectionReason(row.rejectedReason) ?? null)
        : null,
      // First seen PAUSED, DELETED, …: it was approved once, so a later
      // delete still locks the name.
      firstApprovedAt: impliesApproved(row.status) ? now : null,
      metaUpdatedAt: now,
    };
  }

  /**
   * One update or adoption, with its event and lock. Skipped (false) when a
   * webhook wrote the row after the list was fetched: the list is older, and
   * writing it would move the status back and repeat the event and the bell.
   */
  private async write(
    tx: DbTx,
    workspaceId: string,
    wabaId: string,
    w: PreparedWrite,
    lockedUntil: Date,
    listedAt: Date,
  ): Promise<boolean> {
    const updated = await tx
      .update(t)
      .set(w.values)
      .where(
        and(
          eq(t.id, w.id),
          or(isNull(t.metaUpdatedAt), lte(t.metaUpdatedAt, listedAt)),
        ),
      )
      .returning({ id: t.id });
    if (updated.length === 0) {
      this.logger.debug(
        `Template ${w.id} changed after the list was fetched; sync left it`,
      );
      return false;
    }
    if (w.plan.event) {
      await this.events.record(tx, {
        ...w.plan.event,
        templateId: w.id,
        workspaceId,
      });
    }
    if (w.plan.lock) {
      await this.names.addLock(tx, {
        wabaId,
        name: w.row.name,
        language: w.row.language,
        lockedUntil,
        source: 'deleted_elsewhere',
      });
    }
    return true;
  }

  /** Success: counts (when Meta gave them), the clock, the error cleared. */
  private async saveState(
    tx: DbTx,
    workspaceId: string,
    wabaId: string,
    s: {
      name: string | null;
      templateCount: number | null;
      templateLimit: number | null;
      now: Date;
    },
  ): Promise<void> {
    const set: Partial<typeof whatsappWabaStates.$inferInsert> = {
      lastSyncedAt: s.now,
      lastSyncError: null,
      updatedAt: s.now,
    };
    if (s.name !== null) set.name = s.name;
    if (s.templateCount !== null) set.templateCount = s.templateCount;
    if (s.templateLimit !== null) set.templateLimit = s.templateLimit;
    await tx
      .insert(whatsappWabaStates)
      .values({ workspaceId, wabaId, ...set })
      .onConflictDoUpdate({
        target: [whatsappWabaStates.workspaceId, whatsappWabaStates.wabaId],
        set,
      });
  }

  /** Failure: only `last_sync_error`; rows and the success clock untouched. */
  private async recordFailure(
    workspaceId: string,
    wabaId: string,
    err: unknown,
    now: Date,
  ): Promise<void> {
    const set = {
      lastSyncError: { message: syncErrorMessage(err), at: now.toISOString() },
      updatedAt: now,
    };
    try {
      await this.db
        .insert(whatsappWabaStates)
        .values({ workspaceId, wabaId, ...set })
        .onConflictDoUpdate({
          target: [whatsappWabaStates.workspaceId, whatsappWabaStates.wabaId],
          set,
        });
    } catch (saveErr) {
      this.logger.warn(
        `Could not record the sync failure of WABA ${wabaId} (workspace ${workspaceId}): ${describeError(saveErr)}`,
      );
    }
  }

  /** One bell per changed row, from the committed row. Never fails the sync. */
  private async notifyAll(
    toNotify: { id: string; event: TemplateNotifyEvent }[],
  ): Promise<void> {
    if (toNotify.length === 0) return;
    let rows: WhatsAppMessageTemplate[];
    try {
      rows = await this.db
        .select()
        .from(t)
        .where(
          inArray(
            t.id,
            toNotify.map((n) => n.id),
          ),
        );
    } catch (err) {
      this.logger.warn(
        `Template sync could not load ${toNotify.length} row(s) to notify: ${describeError(err)}`,
      );
      return;
    }
    const byId = new Map(rows.map((r) => [r.id, r] as const));
    for (const n of toNotify) {
      const row = byId.get(n.id);
      if (!row) continue;
      try {
        await this.notifier.notify(row, n.event);
      } catch (err) {
        this.logger.warn(
          `Template notification failed (template ${n.id}): ${describeError(err)}`,
        );
      }
    }
  }
}
