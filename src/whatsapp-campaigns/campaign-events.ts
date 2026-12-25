import { eq, sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import { whatsappCampaignEvents } from '../drizzle/schema/whatsapp-campaigns.schema';
import type { Tx } from './audience.queries';

/** What the "What happened" list of a campaign is made of. */
export type CampaignEventType =
  | 'asked'
  | 'approved'
  | 'sent_back'
  | 'taken_back'
  | 'launched'
  | 'cancelled'
  | 'started'
  | 'paused'
  | 'allowed_again'
  | 'resumed'
  | 'changed'
  | 'retried'
  | 'time_skipped'
  | 'time_restored'
  | 'time_changed'
  | 'stopped'
  | 'finished';

/** `data` holds numbers and codes, never a person's name or phone. */
export async function recordEvent(
  db: DbType | Tx,
  campaignId: string,
  type: CampaignEventType,
  data: Record<string, unknown> = {},
  actorUserId: string | null = null,
): Promise<string> {
  const [row] = await db
    .insert(whatsappCampaignEvents)
    .values({
      campaignId,
      type,
      data,
      actorUserId,
      // Not now(): two events of one transaction keep their order.
      createdAt: sql`clock_timestamp()`,
    })
    .returning({ id: whatsappCampaignEvents.id });
  return row.id;
}

/** Who got the notification about an event, by user id. */
export async function noteTold(
  db: DbType,
  eventId: string,
  userIds: string[],
): Promise<void> {
  if (userIds.length === 0) return;
  await db
    .update(whatsappCampaignEvents)
    .set({
      data: sql`${whatsappCampaignEvents.data} || ${JSON.stringify({ told: userIds })}::jsonb`,
    })
    .where(eq(whatsappCampaignEvents.id, eventId));
}
