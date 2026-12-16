import { Injectable } from '@nestjs/common';
import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import type { DbOrTx, DbType } from '../../drizzle/db';
import {
  whatsappMessageTemplates,
  type NewWhatsAppMessageTemplate,
  type WhatsAppTemplateComponent,
  type WhatsAppMessageTemplate,
  type WhatsAppTemplateCategory,
  type WhatsAppTemplateRowStatus,
} from '../../drizzle/schema/whatsapp-templates.schema';
import { HIDDEN_STATUSES } from '../lib/template-status';
import type {
  ParameterFormat,
  TemplateSpec,
  TemplateType,
} from '../types/template-spec.types';

const t = whatsappMessageTemplates;

/** The partial unique index that keeps one non-draft (name, language) per WABA. */
const NAME_LANG_INDEX = 'whatsapp_templates_ws_waba_name_lang_uq';

export type ClaimResult =
  | 'claimed'
  | 'not_a_draft'
  | 'version_mismatch'
  | 'name_taken'
  | 'not_found';

export interface ClaimInput {
  id: string;
  workspaceId: string;
  draftVersion: number;
  userId: string;
  /** The acting channel, re-resolved at submit (spec 5.1). */
  channelId: number;
  requestedCategory: string;
  /** Meta's `_` form; the name is never rewritten (reconcile compares raw strings). */
  language: string;
  /** Written in the same statement as SUBMITTING. */
  submittedAt: Date;
}

export interface SubmitError {
  code: string;
  message: string;
  metaCode: number | null;
  metaSubcode: number | null;
  at: string;
}

export interface SubmittedTemplate {
  metaTemplateId: string;
  status: string;
  category: string;
  /** Null (library use): Meta's row could not be read; the sync fills it. */
  parameterFormat: ParameterFormat | null;
  ttlSeconds: number | null;
  /** Null (library use): Meta's row could not be read or parsed. */
  spec: TemplateSpec | null;
  templateType: TemplateType;
  /**
   * Meta's own components, read back after a library use. Left out on
   * submit: our create body carries sample handles and is never stored.
   */
  components?: WhatsAppTemplateComponent[];
}

/** The SUBMITTING row a library use claims before Meta is called. */
export interface LibraryClaimInput {
  workspaceId: string;
  /** The acting channel (spec 5.1). */
  channelId: number;
  wabaId: string;
  name: string;
  /** Meta's `_` form. */
  language: string;
  /** The category asked for; Meta's returned one replaces it. */
  category: 'UTILITY' | 'AUTHENTICATION';
  templateType: TemplateType;
  libraryTemplateName: string;
  userId: string;
  submittedAt: Date;
}

/** What an accepted edit writes (spec 5.6.3). */
export interface EditedTemplate {
  spec: TemplateSpec;
  parameterFormat: ParameterFormat;
  templateType: TemplateType;
  /** Only when Meta was sent one; `undefined` leaves the column as it is. */
  ttlSeconds?: number;
  userId: string;
  at: Date;
  /** `planStatusUpdate`'s patch when the edit went to review; null keeps the status. */
  statusPatch: Partial<NewWhatsAppMessageTemplate> | null;
}

/**
 * What `storeEdited` did:
 * - `stored`: the row still had the status read before Meta was called; it
 *   holds the edit and the status move.
 * - `status_moved`: a webhook or sync moved the status meanwhile. The edit
 *   (spec, editor) is stored, the status they wrote is left alone.
 * - `gone`: the row no longer exists; nothing was written.
 */
export type EditStoreResult =
  | { outcome: 'stored' }
  | { outcome: 'status_moved'; status: string }
  | { outcome: 'gone' };

/** A local-only edit (spec 5.6.3): nothing Meta receives changed. */
export interface LocalEdit {
  spec: TemplateSpec;
  userId: string;
  at: Date;
}

/**
 * - `stored`: the row was still SUBMITTING and now holds Meta's answer.
 * - `adopted`: a sync adopted the row first (it carries our Meta id); only
 *   the submit error is cleared, Meta's columns are the sync's.
 * - `gone`: neither (the row was reverted or removed meanwhile).
 */
export type StoreResult = 'stored' | 'adopted' | 'gone';

function isNameLangViolation(err: unknown): boolean {
  const e = err as {
    code?: string;
    constraint?: string;
    cause?: { code?: string; constraint?: string };
  } | null;
  const pg = e?.code === '23505' ? e : e?.cause;
  return pg?.code === '23505' && pg.constraint === NAME_LANG_INDEX;
}

/**
 * The row writes of submit (spec 5.6.2). Every method takes the executor, so
 * a caller can run it inside its own transaction; the database is the only
 * referee between a submit, an autosave and a sync.
 */
@Injectable()
export class TemplateWriteRepository {
  /**
   * DRAFT → SUBMITTING in ONE conditional UPDATE, with `submitted_at` in the
   * same statement: a sync that sees SUBMITTING with a null `submitted_at`
   * reverts it at once. The UPDATE runs in its own transaction (a savepoint
   * under a caller's), so a unique violation leaves the caller's work intact.
   */
  async claimForSubmit(dbx: DbOrTx, i: ClaimInput): Promise<ClaimResult> {
    let claimed: { id: string }[];
    try {
      // On a transaction this opens a savepoint; both callbacks get a tx, so
      // the narrowing is only to call one signature, not two.
      claimed = await (dbx as DbType).transaction((tx) =>
        tx
          .update(t)
          .set({
            status: 'SUBMITTING',
            submittedByUserId: i.userId,
            submittedAt: i.submittedAt,
            requestedCategory: i.requestedCategory,
            channelId: i.channelId,
            language: i.language,
            updatedAt: i.submittedAt,
          })
          .where(
            and(
              eq(t.id, i.id),
              eq(t.workspaceId, i.workspaceId),
              eq(t.status, 'DRAFT'),
              eq(t.draftVersion, i.draftVersion),
            ),
          )
          .returning({ id: t.id }),
      );
    } catch (err) {
      if (isNameLangViolation(err)) return 'name_taken';
      throw err;
    }
    if (claimed.length > 0) return 'claimed';

    const [row] = await dbx
      .select({ status: t.status, draftVersion: t.draftVersion })
      .from(t)
      .where(and(eq(t.id, i.id), eq(t.workspaceId, i.workspaceId)))
      .limit(1);
    if (!row) return 'not_found';
    if (row.status !== 'DRAFT') return 'not_a_draft';
    return 'version_mismatch';
  }

  /**
   * SUBMITTING → DRAFT after a definite refusal (or a failed sample upload).
   * A row Meta already holds (adopted by a sync) is never moved back.
   */
  async revertToDraft(
    dbx: DbOrTx,
    id: string,
    lastSubmitError: SubmitError,
  ): Promise<void> {
    await dbx
      .update(t)
      .set({ status: 'DRAFT', lastSubmitError, updatedAt: new Date() })
      .where(
        and(eq(t.id, id), eq(t.status, 'SUBMITTING'), isNull(t.metaTemplateId)),
      );
  }

  /**
   * Restarts the 10-minute clock of an unanswered claim, just before Meta is
   * asked (the sample uploads before it can take minutes). Conditional, so a
   * row a sync already reverted or removed answers false: Meta must not be
   * called for it, or it would create a template no row waits for.
   */
  async refreshClaim(dbx: DbOrTx, id: string, at: Date): Promise<boolean> {
    const refreshed = await dbx
      .update(t)
      .set({ submittedAt: at })
      .where(
        and(eq(t.id, id), eq(t.status, 'SUBMITTING'), isNull(t.metaTemplateId)),
      )
      .returning({ id: t.id });
    return refreshed.length > 0;
  }

  /**
   * Meta's answer to the create. `meta_updated_at = now` so a sync holding an
   * older list defers to it. Our create body is never stored as `components`
   * (it carries sample handles); the next sync writes Meta's own.
   * `first_approved_at` is set when Meta answers APPROVED.
   */
  async storeSubmitted(
    dbx: DbOrTx,
    id: string,
    s: SubmittedTemplate,
  ): Promise<StoreResult> {
    const now = new Date();
    const approved = s.status === 'APPROVED';
    const stored = await dbx
      .update(t)
      .set({
        metaTemplateId: s.metaTemplateId,
        status: s.status as WhatsAppTemplateRowStatus,
        category: s.category as WhatsAppTemplateCategory,
        parameterFormat: s.parameterFormat,
        ttlSeconds: s.ttlSeconds,
        spec: s.spec,
        templateType: s.templateType,
        ...(s.components !== undefined && { components: s.components }),
        ...(approved && {
          firstApprovedAt: sql`COALESCE(${t.firstApprovedAt}, ${now})`,
        }),
        lastSubmitError: null,
        metaUpdatedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(t.id, id),
          eq(t.status, 'SUBMITTING'),
          or(isNull(t.metaTemplateId), eq(t.metaTemplateId, s.metaTemplateId)),
        ),
      )
      .returning({ id: t.id });
    if (stored.length > 0) return 'stored';

    // A webhook or sync adopted it between the create and this write: the
    // status and every column it wrote are Meta's own, so they stay. Never
    // fail or revert it. What it never writes is the read-back of a library
    // use (spec, components, type): a library claim has none of them yet,
    // so they fill in only where still empty, never over what is stored.
    const stillClaim = sql`${t.spec} IS NULL`;
    const adopted = await dbx
      .update(t)
      .set({
        lastSubmitError: null,
        updatedAt: now,
        ...(s.spec !== null && {
          spec: sql`COALESCE(${t.spec}, ${JSON.stringify(s.spec)}::jsonb)`,
          templateType: sql`CASE WHEN ${stillClaim} THEN ${s.templateType}::varchar ELSE ${t.templateType} END`,
        }),
        ...(s.spec !== null &&
          s.parameterFormat !== null && {
            parameterFormat: sql`CASE WHEN ${stillClaim} THEN ${s.parameterFormat}::varchar ELSE ${t.parameterFormat} END`,
          }),
        ...(s.components !== undefined &&
          s.components.length > 0 && {
            components: sql`CASE WHEN jsonb_array_length(${t.components}) = 0 THEN ${JSON.stringify(s.components)}::jsonb ELSE ${t.components} END`,
          }),
      })
      .where(and(eq(t.id, id), eq(t.metaTemplateId, s.metaTemplateId)))
      .returning({ id: t.id });
    return adopted.length > 0 ? 'adopted' : 'gone';
  }

  /**
   * Library use (spec 5.13): a new row, SUBMITTING, with `submitted_at` in
   * the same statement, before Meta is called. Like a submit claim it holds
   * the (name, language) against a second use, and a sync adopts it or
   * reverts it if Meta's answer never arrives. Inserted in its own
   * transaction (a savepoint under a caller's): a unique violation answers
   * `name_taken` and leaves the caller's work intact.
   */
  async insertLibraryClaim(
    dbx: DbOrTx,
    i: LibraryClaimInput,
  ): Promise<{ id: string } | 'name_taken'> {
    try {
      const [inserted] = await (dbx as DbType).transaction((tx) =>
        tx
          .insert(t)
          .values({
            workspaceId: i.workspaceId,
            channelId: i.channelId,
            wabaId: i.wabaId,
            name: i.name,
            language: i.language,
            category: i.category,
            status: 'SUBMITTING',
            templateType: i.templateType,
            parameterFormat: 'POSITIONAL',
            requestedCategory: i.category,
            libraryTemplateName: i.libraryTemplateName,
            createdByUserId: i.userId,
            submittedByUserId: i.userId,
            submittedAt: i.submittedAt,
            lastEditedAt: i.submittedAt,
            updatedAt: i.submittedAt,
          })
          .returning({ id: t.id }),
      );
      return { id: inserted.id };
    } catch (err) {
      if (isNameLangViolation(err)) return 'name_taken';
      throw err;
    }
  }

  /**
   * Meta refused a library use: the claimed row goes, so nothing of the
   * attempt stays. Only while it is still our SUBMITTING claim: a row a sync
   * adopted (it carries Meta's id) is Meta's and stays.
   */
  async deleteLibraryClaim(dbx: DbOrTx, id: string): Promise<void> {
    await dbx
      .delete(t)
      .where(
        and(eq(t.id, id), eq(t.status, 'SUBMITTING'), isNull(t.metaTemplateId)),
      );
  }

  /**
   * Meta accepted an edit: the new spec, who edited it and when, the status
   * move (if any) and `meta_updated_at = at`, so a sync holding an older
   * list defers to it. `last_submit_error` is cleared. Our edit body is never
   * stored as `components` (it carries sample handles); the next sync writes
   * Meta's own.
   *
   * Conditional on `expectedStatus` (the status read before Meta was
   * called): a status a webhook or sync wrote meanwhile is never overwritten.
   * Then only the edit itself is stored, without the status patch.
   */
  async storeEdited(
    dbx: DbOrTx,
    id: string,
    expectedStatus: string,
    e: EditedTemplate,
  ): Promise<EditStoreResult> {
    const edit = {
      spec: e.spec,
      parameterFormat: e.parameterFormat,
      templateType: e.templateType,
      ...(e.ttlSeconds !== undefined && { ttlSeconds: e.ttlSeconds }),
      lastEditedAt: e.at,
      lastEditedByUserId: e.userId,
      lastSubmitError: null,
      updatedAt: e.at,
    };
    const stored = await dbx
      .update(t)
      .set({ ...edit, ...e.statusPatch, metaUpdatedAt: e.at })
      .where(
        and(
          eq(t.id, id),
          eq(t.status, expectedStatus as WhatsAppTemplateRowStatus),
        ),
      )
      .returning({ id: t.id });
    if (stored.length > 0) return { outcome: 'stored' };

    // The status moved: keep it (and its meta_updated_at), store the edit.
    const [moved] = await dbx
      .update(t)
      .set(edit)
      .where(eq(t.id, id))
      .returning({ status: t.status });
    return moved
      ? { outcome: 'status_moved', status: moved.status }
      : { outcome: 'gone' };
  }

  /**
   * A local-only edit: the spec and who edited it. The status,
   * `meta_updated_at` and `last_submit_error` stay as they are (Meta was not
   * asked). False when the row is gone, or was hidden (deleted) meanwhile.
   */
  async storeLocalEdit(
    dbx: DbOrTx,
    id: string,
    e: LocalEdit,
  ): Promise<boolean> {
    const stored = await dbx
      .update(t)
      .set({
        spec: e.spec,
        lastEditedAt: e.at,
        lastEditedByUserId: e.userId,
        updatedAt: e.at,
      })
      .where(and(eq(t.id, id), notInArray(t.status, [...HIDDEN_STATUSES])))
      .returning({ id: t.id });
    return stored.length > 0;
  }

  /** A refused edit: the row stays as it was, only `last_submit_error` changes. */
  async setLastSubmitError(
    dbx: DbOrTx,
    id: string,
    lastSubmitError: SubmitError,
  ): Promise<void> {
    await dbx
      .update(t)
      .set({ lastSubmitError, updatedAt: new Date() })
      .where(eq(t.id, id));
  }

  /**
   * Every row of one template (the group: workspace, WABA, name), drafts
   * included, oldest first.
   */
  async findGroupRows(
    dbx: DbOrTx,
    workspaceId: string,
    wabaId: string,
    name: string,
  ): Promise<WhatsAppMessageTemplate[]> {
    return dbx
      .select()
      .from(t)
      .where(
        and(
          eq(t.workspaceId, workspaceId),
          eq(t.wabaId, wabaId),
          eq(t.name, name),
        ),
      )
      .orderBy(asc(t.createdAt), asc(t.id));
  }

  /** Deletes the rows (their events cascade). The ids come from a workspace-scoped read. */
  async deleteRows(dbx: DbOrTx, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await dbx.delete(t).where(inArray(t.id, ids));
  }

  /**
   * Deletes the rows that are still drafts. `status = 'DRAFT'` is in the
   * statement, so a draft a submit claimed meanwhile (SUBMITTING) is never
   * removed under it. Returns how many went.
   */
  async deleteDraftRows(dbx: DbOrTx, ids: string[]): Promise<number> {
    if (ids.length === 0) return 0;
    const deleted = await dbx
      .delete(t)
      .where(and(inArray(t.id, ids), eq(t.status, 'DRAFT')))
      .returning({ id: t.id });
    return deleted.length;
  }

  /** Inserts a new row (a draft made by Add language or Duplicate); its id. */
  async insertDraft(
    dbx: DbOrTx,
    row: NewWhatsAppMessageTemplate,
  ): Promise<string> {
    const [inserted] = await dbx.insert(t).values(row).returning({ id: t.id });
    return inserted.id;
  }

  /**
   * Whether a draft of this workspace and WABA already has the name. Drafts
   * never make a name taken for `TemplateNamesService.check`, so Duplicate
   * asks this too: two copies of one template should not share a name.
   */
  async draftNameExists(
    dbx: DbOrTx,
    workspaceId: string,
    wabaId: string,
    name: string,
  ): Promise<boolean> {
    const rows = await dbx
      .select({ id: t.id })
      .from(t)
      .where(
        and(
          eq(t.workspaceId, workspaceId),
          eq(t.wabaId, wabaId),
          eq(t.name, name),
          eq(t.status, 'DRAFT'),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  /** The row as it stands, for the notification after commit. */
  async findById(
    dbx: DbOrTx,
    id: string,
  ): Promise<WhatsAppMessageTemplate | null> {
    const [row] = await dbx.select().from(t).where(eq(t.id, id)).limit(1);
    return row ?? null;
  }
}
