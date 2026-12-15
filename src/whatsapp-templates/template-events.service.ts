import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { DbOrTx, DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { whatsappTemplateEvents } from '../drizzle/schema/whatsapp-template-records.schema';

export type NewTemplateEvent = typeof whatsappTemplateEvents.$inferInsert;

/**
 * A template's History (spec 3.4): what happened to it, and who did it
 * (`actorUserId` null = Meta). Also the source of the edit quota.
 */
@Injectable()
export class TemplateEventsService {
  constructor(@Inject(DRIZZLE) private readonly db: DbType) {}

  /** Writes one event, inside the caller's transaction when given one. */
  async record(exec: DbOrTx, e: NewTemplateEvent): Promise<void> {
    await exec.insert(whatsappTemplateEvents).values(e);
  }

  /**
   * When the row's edits that count toward Meta's edit quota were made,
   * oldest first. The 24 h / 30 d windows are `computeEditQuota`'s job.
   */
  async editTimes(templateId: string): Promise<Date[]> {
    const rows = await this.db
      .select({ createdAt: whatsappTemplateEvents.createdAt })
      .from(whatsappTemplateEvents)
      .where(
        and(
          eq(whatsappTemplateEvents.templateId, templateId),
          eq(whatsappTemplateEvents.type, 'edited'),
          sql`(${whatsappTemplateEvents.data}->>'countsTowardQuota') = 'true'`,
        ),
      )
      .orderBy(asc(whatsappTemplateEvents.createdAt));
    return rows.map((r) => r.createdAt);
  }
}
