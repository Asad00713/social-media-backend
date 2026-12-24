import { sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import type { WaSendMode } from '../drizzle/schema/whatsapp-campaigns.schema';

/** What the campaign list says about a WhatsApp campaign. */
export interface WhatsAppCampaignBriefDto {
  messageCount: number;
  /** False = "No people yet". */
  hasPeople: boolean;
  /** Null = "Not scheduled". */
  sendMode: WaSendMode | null;
  startAt: string | null;
}

/** A plain function: CampaignsService reads the global db, without DI. */
export async function loadCampaignBriefs(
  db: DbType,
  campaignIds: string[],
): Promise<Map<string, WhatsAppCampaignBriefDto>> {
  const res = await db.execute<{
    id: string;
    messages: number;
    has_people: boolean;
    send_mode: WaSendMode | null;
    start_at: Date | string | null;
  }>(sql`
    SELECT w.campaign_id AS id, w.send_mode, w.start_at,
           (SELECT count(*)::int FROM whatsapp_campaign_messages m
             WHERE m.campaign_id = w.campaign_id) AS messages,
           EXISTS (SELECT 1 FROM whatsapp_campaign_sources s
                    WHERE s.campaign_id = w.campaign_id
                      AND s.mode = 'include') AS has_people
      FROM whatsapp_campaigns w
     WHERE w.campaign_id IN
           (SELECT jsonb_array_elements_text(${JSON.stringify(campaignIds)}::jsonb)::uuid)
  `);
  return new Map(
    res.rows.map((r) => [
      r.id,
      {
        messageCount: Number(r.messages),
        hasPeople: r.has_people,
        sendMode: r.send_mode,
        startAt: r.start_at ? new Date(r.start_at).toISOString() : null,
      },
    ]),
  );
}
