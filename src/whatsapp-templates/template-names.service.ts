import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, gt, ne, sql } from 'drizzle-orm';
import type { DbOrTx, DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import {
  whatsappTemplateEvents,
  whatsappTemplateNameLocks,
  type WhatsAppTemplateLockSource,
} from '../drizzle/schema/whatsapp-template-records.schema';
import { whatsappMessageTemplates } from '../drizzle/schema/whatsapp-templates.schema';
import { templateError } from './whatsapp-template-errors';
import { NAME_MAX, NAME_PATTERN } from './whatsapp-template-limits';
import { WabaResolver } from './waba-resolver.service';

export interface NameQuery {
  wabaId: string;
  name: string;
  language: string;
  /** The draft being edited; decides new-template vs add-language mode. */
  excludeId?: string;
  /**
   * Add-language mode for a draft not created yet (`POST /:id/languages`):
   * only (name, language) counts, as for a draft made by Add language.
   */
  addLanguage?: boolean;
}

export interface NameAvailability {
  name: string;
  state: 'available' | 'taken' | 'locked' | 'invalid';
  lockedUntil: string | null;
  taken: { groupKey: string; languages: string[] } | null;
}

export interface NameLock {
  wabaId: string;
  name: string;
  language: string;
  lockedUntil: Date;
  source: WhatsAppTemplateLockSource;
}

/**
 * Whether a template name can be used (spec 5.6.1) and Meta's 30-day name
 * locks (spec 3.4). Local data only: the mirror (at most 5 minutes old) plus
 * the lock table. Meta stays the final word at submit.
 *
 * Drafts never make a name taken (they are exempt from uniqueness, spec 3.1),
 * so two drafts may share a name; only Meta rows (and SUBMITTING ones) count.
 */
@Injectable()
export class TemplateNamesService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly wabas: WabaResolver,
  ) {}

  async check(workspaceId: string, q: NameQuery): Promise<NameAvailability> {
    const known = await this.wabas.listWabas(workspaceId);
    if (!known.some((w) => w.wabaId === q.wabaId)) {
      throw templateError('WABA_NOT_FOUND');
    }

    const result = (
      state: NameAvailability['state'],
      lockedUntil: Date | null = null,
      taken: NameAvailability['taken'] = null,
    ): NameAvailability => ({
      name: q.name,
      state,
      lockedUntil: lockedUntil ? lockedUntil.toISOString() : null,
      taken,
    });

    if (!q.name || q.name.length > NAME_MAX || !NAME_PATTERN.test(q.name)) {
      return result('invalid');
    }

    // Add-language mode: the draft only has to clear its own (name, language).
    // Any other draft (a brand-new template) is checked by name alone.
    const addLanguage =
      q.addLanguage === true ||
      (await this.isAddLanguageMode(workspaceId, q.wabaId, q.excludeId));
    const languageScope = addLanguage
      ? eq(whatsappTemplateNameLocks.language, q.language)
      : undefined;

    const [lock] = await this.db
      .select({ lockedUntil: whatsappTemplateNameLocks.lockedUntil })
      .from(whatsappTemplateNameLocks)
      .where(
        and(
          eq(whatsappTemplateNameLocks.wabaId, q.wabaId),
          eq(whatsappTemplateNameLocks.name, q.name),
          gt(whatsappTemplateNameLocks.lockedUntil, new Date()),
          languageScope,
        ),
      )
      .orderBy(desc(whatsappTemplateNameLocks.lockedUntil))
      .limit(1);
    if (lock) return result('locked', lock.lockedUntil);

    const rows = await this.db
      .select({ language: whatsappMessageTemplates.language })
      .from(whatsappMessageTemplates)
      .where(
        and(
          eq(whatsappMessageTemplates.workspaceId, workspaceId),
          eq(whatsappMessageTemplates.wabaId, q.wabaId),
          eq(whatsappMessageTemplates.name, q.name),
          ne(whatsappMessageTemplates.status, 'DRAFT'),
          addLanguage
            ? eq(whatsappMessageTemplates.language, q.language)
            : undefined,
        ),
      );
    if (rows.length > 0) {
      const languages = [...new Set(rows.map((r) => r.language))].sort();
      return result('taken', null, {
        groupKey: `${q.wabaId}:${q.name}`,
        languages,
      });
    }

    return result('available');
  }

  /**
   * Record that Meta holds (wabaId, name, language) until `lockedUntil`.
   * A repeat for the same triple only ever extends the lock, and the source
   * follows whichever lock lasts longer. Pass the caller's transaction so the
   * lock commits with the delete that caused it.
   */
  async addLock(exec: DbOrTx, l: NameLock): Promise<void> {
    const t = whatsappTemplateNameLocks;
    await exec
      .insert(t)
      .values({
        wabaId: l.wabaId,
        name: l.name,
        language: l.language,
        lockedUntil: l.lockedUntil,
        source: l.source,
      })
      .onConflictDoUpdate({
        target: [t.wabaId, t.name, t.language],
        set: {
          lockedUntil: sql`GREATEST(excluded.locked_until, ${t.lockedUntil})`,
          source: sql`CASE WHEN excluded.locked_until > ${t.lockedUntil} THEN excluded.source ELSE ${t.source} END`,
        },
      });
  }

  /** Whether the draft was created by "Add language" (its `draft_created` event says so). */
  async isAddLanguageDraft(rowId: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: whatsappTemplateEvents.id })
      .from(whatsappTemplateEvents)
      .where(
        and(
          eq(whatsappTemplateEvents.templateId, rowId),
          eq(whatsappTemplateEvents.type, 'draft_created'),
          sql`${whatsappTemplateEvents.data}->>'via' = 'add_language'`,
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  /** `excludeId` is a DRAFT of this workspace and WABA made by Add language. */
  private async isAddLanguageMode(
    workspaceId: string,
    wabaId: string,
    excludeId: string | undefined,
  ): Promise<boolean> {
    if (!excludeId) return false;
    const [row] = await this.db
      .select({ status: whatsappMessageTemplates.status })
      .from(whatsappMessageTemplates)
      .where(
        and(
          eq(whatsappMessageTemplates.id, excludeId),
          eq(whatsappMessageTemplates.workspaceId, workspaceId),
          eq(whatsappMessageTemplates.wabaId, wabaId),
        ),
      )
      .limit(1);
    if (row?.status !== 'DRAFT') return false;
    return this.isAddLanguageDraft(excludeId);
  }
}
