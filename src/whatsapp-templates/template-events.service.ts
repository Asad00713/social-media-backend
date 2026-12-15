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
  /** The last `created_at` this instance handed out, in epoch ms. */
  private lastAt = 0;

  constructor(@Inject(DRIZZLE) private readonly db: DbType) {}

  /**
   * Writes one event, inside the caller's transaction when given one.
   *
   * `created_at` is set here, never left to the column default: the default is
   * `now()`, which is the TRANSACTION's start, so two events written in one
   * transaction (an `edited` and its `status_changed`) would tie and come back
   * in no defined order, and History's "hide PENDING after Edited" rule reads
   * that order. Each call takes `max(now, previous + 1 ms)`, so events written
   * by this service come back in write order. No other column can break the
   * tie (`id` is a random uuid), and this needs no migration. A caller that
   * passes `createdAt` keeps it.
   */
  async record(exec: DbOrTx, e: NewTemplateEvent): Promise<void> {
    await exec
      .insert(whatsappTemplateEvents)
      .values({ ...e, createdAt: e.createdAt ?? this.nextCreatedAt() });
  }

  /** Strictly increasing within this instance (the app has one per process). */
  private nextCreatedAt(): Date {
    this.lastAt = Math.max(Date.now(), this.lastAt + 1);
    return new Date(this.lastAt);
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
