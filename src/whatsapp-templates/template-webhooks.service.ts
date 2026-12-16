import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { isDeepStrictEqual } from 'node:util';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import {
  WHATSAPP_TEMPLATE_CATEGORY,
  whatsappMessageTemplates,
  type NewWhatsAppMessageTemplate,
  type WhatsAppMessageTemplate,
  type WhatsAppTemplateCategory,
  type WhatsAppTemplateComponent,
} from '../drizzle/schema/whatsapp-templates.schema';
import type { WhatsAppTemplateEventData } from '../drizzle/schema/whatsapp-template-records.schema';
import type {
  ParsedCategoryEvent,
  ParsedComponentsEvent,
  ParsedQualityEvent,
  ParsedTemplateEvent,
} from '../channels/services/whatsapp-template.util';
import {
  planStatusUpdate,
  type StatusPlan,
  type StatusUpdate,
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
import { NAME_LOCK_DAYS } from './whatsapp-template-limits';
import { TemplateEventsService } from './template-events.service';
import { TemplateNamesService } from './template-names.service';
import {
  TemplateNotifyService,
  type TemplateNotifyEvent,
} from './template-notify.service';

const DAY_MS = 24 * 60 * 60 * 1000;
const t = whatsappMessageTemplates;

const PAUSE_REASONS = [
  'FIRST_PAUSE',
  'SECOND_PAUSE',
  'RATE_LIMITING_PAUSE',
] as const;

/** Where a component sits in Meta's order, for one we have to add. */
const COMPONENT_RANK: Record<string, number> = {
  HEADER: 0,
  BODY: 1,
  FOOTER: 2,
  BUTTONS: 3,
};

/**
 * `name` and code of an error, for a log line. Never its message: a Drizzle
 * message embeds query parameters (template names, texts).
 */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  const own = (err as { code?: unknown }).code;
  const cause = (err as { cause?: unknown }).cause;
  const fromCause =
    cause && typeof cause === 'object'
      ? (cause as { code?: unknown }).code
      : undefined;
  const code = own ?? fromCause;
  return typeof code === 'string' || typeof code === 'number'
    ? `${err.name} (code ${code})`
    : err.name;
}

/** Drops `undefined` and `null` values so the event's jsonb holds only facts. */
function facts(data: Record<string, unknown>): WhatsAppTemplateEventData {
  return Object.fromEntries(
    Object.entries(data).filter(([, v]) => v !== undefined && v !== null),
  ) as WhatsAppTemplateEventData;
}

function isPauseReason(
  v: string | undefined,
): v is (typeof PAUSE_REASONS)[number] {
  return (PAUSE_REASONS as readonly string[]).includes(v ?? '');
}

function isCategory(v: string): v is WhatsAppTemplateCategory {
  return (WHATSAPP_TEMPLATE_CATEGORY as readonly string[]).includes(v);
}

/** Puts a new component where Meta would have it (HEADER, BODY, FOOTER, BUTTONS). */
function insertInOrder(
  list: WhatsAppTemplateComponent[],
  c: WhatsAppTemplateComponent,
): WhatsAppTemplateComponent[] {
  const rank = COMPONENT_RANK[c.type];
  const at = list.findIndex(
    (x) => x.type in COMPONENT_RANK && COMPONENT_RANK[x.type] > rank,
  );
  return at === -1
    ? [...list, c]
    : [...list.slice(0, at), c, ...list.slice(at)];
}

/**
 * The row's components with what `message_template_components_update` says
 * (spec 5.12). Every `example` is kept: the payload carries texts only. A
 * media header is never touched; a null body or header leaves it as stored; a
 * null footer means the template has none.
 */
export function applyComponentsUpdate(
  current: WhatsAppTemplateComponent[],
  e: Pick<ParsedComponentsEvent, 'body' | 'header' | 'footer' | 'buttons'>,
): WhatsAppTemplateComponent[] {
  let out = current.map((c) => ({ ...c }));
  const find = (type: WhatsAppTemplateComponent['type']) =>
    out.find((c) => c.type === type);

  if (e.body !== null) {
    const body = find('BODY');
    if (body) body.text = e.body;
    else out = insertInOrder(out, { type: 'BODY', text: e.body });
  }

  if (e.header !== null) {
    const header = find('HEADER');
    if (!header) {
      out = insertInOrder(out, {
        type: 'HEADER',
        format: 'TEXT',
        text: e.header,
      });
    } else if (!header.format || header.format.toUpperCase() === 'TEXT') {
      header.text = e.header;
    }
  }

  if (e.footer === null) {
    out = out.filter((c) => c.type !== 'FOOTER');
  } else {
    const footer = find('FOOTER');
    if (footer) footer.text = e.footer;
    else out = insertInOrder(out, { type: 'FOOTER', text: e.footer });
  }

  if (e.buttons !== null) {
    const stored = find('BUTTONS');
    const before = stored?.buttons ?? [];
    const buttons = e.buttons.map((b, i) => {
      const button: Record<string, any> = {
        type: b.type.toUpperCase(),
        text: b.text,
      };
      if (b.url !== undefined) button.url = b.url;
      if (b.phoneNumber !== undefined) button.phone_number = b.phoneNumber;
      const old = before[i];
      if (
        old &&
        String(old.type ?? '').toUpperCase() === button.type &&
        old.example !== undefined
      ) {
        button.example = old.example;
      }
      return button;
    });
    if (buttons.length === 0) {
      out = out.filter((c) => c.type !== 'BUTTONS');
    } else if (stored) {
      stored.buttons = buttons;
    } else {
      out = insertInOrder(out, { type: 'BUTTONS', buttons });
    }
  }

  return out;
}

/**
 * Applies Meta's template webhooks to the mirror (spec 5.12): status,
 * quality, category and components. Every update fans out to each row of
 * (`waba_id`, `meta_template_id`), in whichever workspace: one WABA can be
 * connected to two workspaces. Each row is written in its own transaction
 * with its own History event; its bell rings after the commit. Every kind
 * (status, quality, category, components) re-reads the row `FOR UPDATE`
 * inside that transaction and plans from it, so two deliveries (or a sync)
 * never record the same move twice. A
 * template we do not have is a logged no-op, and one failing row never stops
 * the others.
 *
 * No ordering guard: Meta's template webhooks carry no event time, so a late
 * delivery is applied as it comes (the next sync corrects it).
 */
@Injectable()
export class TemplateWebhooksService {
  private readonly logger = new Logger(TemplateWebhooksService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly events: TemplateEventsService,
    private readonly names: TemplateNamesService,
    private readonly notifier: TemplateNotifyService,
  ) {}

  async applyStatus(events: ParsedTemplateEvent[]): Promise<void> {
    for (const e of events) {
      await this.isolated('status', e, () => this.applyOneStatus(e));
    }
  }

  async applyQuality(events: ParsedQualityEvent[]): Promise<void> {
    for (const e of events) {
      await this.isolated('quality', e, () => this.applyOneQuality(e));
    }
  }

  async applyCategory(events: ParsedCategoryEvent[]): Promise<void> {
    for (const e of events) {
      await this.isolated('category', e, () => this.applyOneCategory(e));
    }
  }

  async applyComponents(events: ParsedComponentsEvent[]): Promise<void> {
    for (const e of events) {
      await this.isolated('components', e, () => this.applyOneComponents(e));
    }
  }

  // ---------------------------------------------------------------- status

  private async applyOneStatus(e: ParsedTemplateEvent): Promise<void> {
    const rows = await this.statusRowsOf(e);
    if (rows.length === 0) {
      this.unknown('status', e);
      return;
    }

    const at = new Date();
    const update: StatusUpdate = {
      status: e.status,
      category: e.category,
      reason: e.reason,
      rejectionInfo: e.rejectionInfo,
      pauseReason: isPauseReason(e.otherInfoTitle)
        ? e.otherInfoTitle
        : undefined,
      disableDate:
        e.disableDate === undefined
          ? undefined
          : new Date(e.disableDate * 1000),
      at,
    };
    const lockedUntil = new Date(at.getTime() + NAME_LOCK_DAYS * DAY_MS);

    for (const row of rows) {
      // A row with no Meta id yet is a SUBMITTING row being adopted.
      const adoptAs = row.metaTemplateId === null ? e.metaTemplateId : null;
      await this.isolatedRow('status', row.id, async () => {
        const written = await this.writeStatus(
          row.id,
          update,
          adoptAs,
          lockedUntil,
        );
        if (written?.plan.notify) {
          await this.ring(written.row, written.plan.notify);
        }
      });
    }
  }

  /**
   * Reads the row `FOR UPDATE`, plans from what it holds now, and writes the
   * row, History event and name lock, all in one transaction. A concurrent
   * delivery or a sync waits for the commit and then plans from this write,
   * so a move is recorded (and rings) once. Null = nothing written.
   * `adoptAs` set = adopting a SUBMITTING row under that Meta id.
   */
  private async writeStatus(
    rowId: string,
    update: StatusUpdate,
    adoptAs: string | null,
    lockedUntil: Date,
  ): Promise<{ row: WhatsAppMessageTemplate; plan: StatusPlan } | null> {
    return this.db.transaction(async (tx) => {
      const where =
        adoptAs === null
          ? eq(t.id, rowId)
          : // The submit's own answer may have landed since the first read.
            and(
              eq(t.id, rowId),
              eq(t.status, 'SUBMITTING'),
              isNull(t.metaTemplateId),
            );
      const [row] = await tx.select().from(t).where(where).for('update');
      if (!row) return null;
      const plan = planStatusUpdate(row, update);
      const set: Partial<NewWhatsAppMessageTemplate> =
        adoptAs === null
          ? plan.patch
          : { ...plan.patch, metaTemplateId: adoptAs };
      const updated = await tx
        .update(t)
        .set(set)
        .where(where)
        .returning({ id: t.id });
      if (updated.length === 0) return null;
      if (plan.event) {
        await this.events.record(tx, {
          ...plan.event,
          templateId: row.id,
          workspaceId: row.workspaceId,
        });
      }
      if (plan.lock) {
        await this.names.addLock(tx, {
          wabaId: row.wabaId,
          name: row.name,
          language: row.language,
          lockedUntil,
          source: 'deleted_elsewhere',
        });
      }
      return {
        row: { ...row, ...set } as WhatsAppMessageTemplate,
        plan,
      };
    });
  }

  // --------------------------------------------------------------- quality

  /** Quality is History only: never a bell (spec 5.15). */
  private async applyOneQuality(e: ParsedQualityEvent): Promise<void> {
    const rows = await this.rowsOf(e);
    if (rows.length === 0) {
      this.unknown('quality', e);
      return;
    }
    const now = new Date();
    for (const row of rows) {
      await this.isolatedRow('quality', row.id, () =>
        this.db.transaction(async (tx) => {
          // Read FOR UPDATE: a concurrent delivery waits, then sees this
          // quality as already recorded and writes no second History event.
          const [locked] = await tx
            .select()
            .from(t)
            .where(eq(t.id, row.id))
            .for('update');
          if (!locked) return;
          await tx
            .update(t)
            .set({
              qualityScore: e.next as MetaQualityScore,
              qualityUpdatedAt: now,
              metaUpdatedAt: now,
              updatedAt: now,
            })
            .where(eq(t.id, row.id));
          if (locked.qualityScore === e.next) return;
          await this.events.record(tx, {
            type: 'quality_changed',
            templateId: locked.id,
            workspaceId: locked.workspaceId,
            data: facts({
              previousQuality: e.previous ?? locked.qualityScore,
              newQuality: e.next,
            }),
            actorUserId: null,
          });
        }),
      );
    }
  }

  // -------------------------------------------------------------- category

  private async applyOneCategory(e: ParsedCategoryEvent): Promise<void> {
    const category = e.kind === 'impending' ? e.correctCategory : e.newCategory;
    if (!isCategory(category)) {
      this.logger.warn(
        `Ignoring template category update with unknown category ${category} (WABA ${e.wabaId}, template ${e.metaTemplateId})`,
      );
      return;
    }
    const rows = await this.rowsOf(e);
    if (rows.length === 0) {
      this.unknown('category', e);
      return;
    }
    const now = new Date();
    for (const row of rows) {
      await this.isolatedRow('category', row.id, async () => {
        if (e.kind === 'impending') {
          // Only announced: the category itself moves on the completed update.
          await this.db
            .update(t)
            .set({
              pendingCategory: category,
              pendingCategoryAt: e.at,
              updatedAt: now,
            })
            .where(eq(t.id, row.id));
          return;
        }
        const previousCategory = e.previousCategory;
        // Read FOR UPDATE, checked and written in one transaction: a
        // concurrent delivery waits, then sees this move as already recorded.
        const moved = await this.db.transaction(async (tx) => {
          const [locked] = await tx
            .select()
            .from(t)
            .where(eq(t.id, row.id))
            .for('update');
          if (!locked) return null;
          // A repeated delivery of a move already recorded: nothing new.
          if (
            locked.category === category &&
            locked.previousCategory === previousCategory &&
            locked.categoryChangedAt !== null
          ) {
            return null;
          }
          const set: Partial<NewWhatsAppMessageTemplate> = {
            previousCategory,
            category,
            categoryChangedAt: now,
            pendingCategory: null,
            pendingCategoryAt: null,
            metaUpdatedAt: now,
            updatedAt: now,
          };
          await tx.update(t).set(set).where(eq(t.id, row.id));
          await this.events.record(tx, {
            type: 'category_changed',
            templateId: row.id,
            workspaceId: locked.workspaceId,
            data: { previousCategory, newCategory: category },
            actorUserId: null,
          });
          return { ...locked, ...set } as WhatsAppMessageTemplate;
        });
        if (!moved) return;
        await this.ring(moved, 'RECATEGORISED', {
          previousCategory,
          newCategory: category,
        });
      });
    }
  }

  // ------------------------------------------------------------ components

  private async applyOneComponents(e: ParsedComponentsEvent): Promise<void> {
    const rows = await this.rowsOf(e);
    if (rows.length === 0) {
      this.unknown('components', e);
      return;
    }
    const now = new Date();
    for (const row of rows) {
      await this.isolatedRow('components', row.id, () =>
        // Read FOR UPDATE, compared and written in one transaction: a
        // concurrent delivery waits, then finds the components already read
        // this way and records nothing.
        this.db.transaction(async (tx) => {
          const [locked] = await tx
            .select()
            .from(t)
            .where(eq(t.id, row.id))
            .for('update');
          if (!locked) return;
          const current = Array.isArray(locked.components)
            ? locked.components
            : [];
          const components = applyComponentsUpdate(current, e);
          // A repeated delivery: the components already read this way.
          if (isDeepStrictEqual(components, current)) return;
          const derived = this.deriveSpec(locked, components);
          await tx
            .update(t)
            .set({
              components,
              spec: derived.spec,
              templateType: derived.templateType,
              metaUpdatedAt: now,
              updatedAt: now,
            })
            .where(eq(t.id, row.id));
          await this.events.record(tx, {
            type: 'components_changed',
            templateId: locked.id,
            workspaceId: locked.workspaceId,
            data: {},
            actorUserId: null,
          });
        }),
      );
    }
  }

  /**
   * Re-derive the spec from the new components, keeping the stored local
   * choices (spec 5.8 merge). Per row and isolated: a stored spec that fails
   * the shape check, or a merge that throws, falls back to the fresh parse.
   */
  private deriveSpec(
    row: WhatsAppMessageTemplate,
    components: WhatsAppTemplateComponent[],
  ): { spec: TemplateSpec | null; templateType: TemplateType } {
    const parsed = parseComponents({
      category: row.category,
      parameter_format: row.parameterFormat,
      components,
      message_send_ttl_seconds: row.ttlSeconds,
    });
    const fresh = { spec: parsed.spec, templateType: parsed.type };
    if (parsed.spec === null || row.spec === null || row.spec === undefined) {
      return fresh;
    }
    try {
      const shape = checkSpecShape(row.spec);
      if (!shape.ok) {
        this.logger.warn(
          `Stored spec of template ${row.id} is unreadable; re-derived without its local fields`,
        );
        return fresh;
      }
      return {
        spec: mergeLocalFields(parsed.spec, shape.spec),
        templateType: parsed.type,
      };
    } catch (err) {
      this.logger.warn(
        `Could not keep the local fields of template ${row.id} (${describeError(err)}); re-derived without them`,
      );
      return fresh;
    }
  }

  // --------------------------------------------------------------- helpers

  /** Every row of the template, in every workspace that mirrors the WABA. */
  private rowsOf(e: {
    wabaId: string;
    metaTemplateId: string;
  }): Promise<WhatsAppMessageTemplate[]> {
    return this.db
      .select()
      .from(t)
      .where(
        and(eq(t.wabaId, e.wabaId), eq(t.metaTemplateId, e.metaTemplateId)),
      );
  }

  /**
   * The rows a status update applies to: every row of (WABA, Meta id), in
   * every workspace, plus the SUBMITTING row a workspace adopts when our
   * submit has no answer yet. Adoption is per workspace: a workspace that
   * already holds the Meta id adopts nothing, one that does not adopts its
   * own row, even when another workspace of the WABA already has one.
   */
  private statusRowsOf(
    e: ParsedTemplateEvent,
  ): Promise<WhatsAppMessageTemplate[]> {
    return this.db
      .select()
      .from(t)
      .where(
        and(
          eq(t.wabaId, e.wabaId),
          or(
            eq(t.metaTemplateId, e.metaTemplateId),
            and(
              eq(t.name, e.name),
              eq(t.language, e.language),
              eq(t.status, 'SUBMITTING'),
              isNull(t.metaTemplateId),
              sql`NOT EXISTS (
                SELECT 1 FROM whatsapp_message_templates AS own
                 WHERE own.workspace_id = ${t.workspaceId}
                   AND own.waba_id = ${e.wabaId}
                   AND own.meta_template_id = ${e.metaTemplateId}
              )`,
            ),
          ),
        ),
      );
  }

  private unknown(
    kind: string,
    e: { wabaId: string; metaTemplateId: string },
  ): void {
    this.logger.debug(
      `No template row for WABA ${e.wabaId} template ${e.metaTemplateId}; ${kind} update ignored`,
    );
  }

  /** After the commit only. `notify` never throws; guarded all the same. */
  private async ring(
    row: WhatsAppMessageTemplate,
    event: TemplateNotifyEvent,
    extra?: { previousCategory?: string; newCategory?: string },
  ): Promise<void> {
    try {
      await this.notifier.notify(row, event, extra);
    } catch (err) {
      this.logger.warn(
        `Template notification failed (template ${row.id}): ${describeError(err)}`,
      );
    }
  }

  private async isolated(
    kind: string,
    e: { wabaId: string; metaTemplateId: string },
    fn: () => Promise<void>,
  ): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.logger.error(
        `WhatsApp template ${kind} update failed (WABA ${e.wabaId}, template ${e.metaTemplateId}): ${describeError(err)}`,
      );
    }
  }

  private async isolatedRow(
    kind: string,
    rowId: string,
    fn: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.logger.error(
        `WhatsApp template ${kind} update failed for row ${rowId}: ${describeError(err)}`,
      );
    }
  }
}
