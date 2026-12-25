import { sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import type {
  PauseReason,
  Repeat,
  WaSendMode,
} from '../drizzle/schema/whatsapp-campaigns.schema';
import { toUiStatus } from '../whatsapp-templates/lib/template-status';
import { loadNextTurns } from './follow-up.queries';
import { loadCounts } from './report.queries';

/** What the campaign list says about a WhatsApp campaign. */
export interface WhatsAppCampaignBriefDto {
  messageCount: number;
  /** False = "No people yet". */
  hasPeople: boolean;
  /** Null = "Not scheduled". */
  sendMode: WaSendMode | null;
  startAt: string | null;
  /** How a repeating campaign repeats. */
  repeat: Repeat | null;
  /**
   * The next time of a launched repeat, or when the next follow-up's turn
   * comes while nobody is in line.
   */
  nextAt: string | null;
  /** Null once launched, and in a draft nobody was asked about. */
  approval: 'asked' | 'sent_back' | null;
  /** "Waiting for Meta's review". */
  isInReview: boolean;
  /** Confirmed at launch; 0 in a draft. */
  plannedPeople: number;
  /** Null unless it is paused. */
  pauseReason: PauseReason | null;
  /** Paused by Meta, and allowed to continue now. */
  isAllowedAgain: boolean;
  /** A person ended it early. */
  isStopped: boolean;
  /** Null before the first message. Of a repeat: its last time. */
  progress: {
    total: number;
    waiting: number;
    reached: number;
    /** Different people: with a follow-up one person counts in `reached` twice. */
    peopleReached: number;
    delivered: number;
    read: number;
    replied: number;
    failed: number;
    stoppedOffers: number;
    repliesWaiting: number;
  } | null;
}

/** A plain function: CampaignsService reads the global db, without DI. */
export async function loadCampaignBriefs(
  db: DbType,
  campaignIds: string[],
): Promise<Map<string, WhatsAppCampaignBriefDto>> {
  const [res, counts] = await Promise.all([
    db.execute<{
      id: string;
      status: string;
      messages: number;
      has_people: boolean;
      send_mode: WaSendMode | null;
      start_at: Date | string | null;
      repeat: Repeat | null;
      next_time: Date | string | null;
      approval: 'asked' | 'approved' | 'sent_back' | null;
      planned_people: number;
      pause_reason: PauseReason | null;
      is_allowed_again: boolean;
      is_stopped: boolean;
      template_status: string | null;
    }>(sql`
      SELECT w.campaign_id AS id, c.status, w.send_mode, w.start_at, w.approval,
             CASE WHEN w.send_mode = 'repeat' THEN w.repeat END AS repeat,
             (SELECT min(x.planned_at) FROM whatsapp_campaign_runs x
               WHERE x.campaign_id = w.campaign_id AND x.started_at IS NULL
                 AND x.skipped_at IS NULL) AS next_time,
             w.planned_people, w.pause_reason,
             w.allowed_again_at IS NOT NULL AS is_allowed_again,
             w.stopped_at IS NOT NULL AND c.status = 'completed' AS is_stopped,
             (SELECT count(*)::int FROM whatsapp_campaign_messages m
               WHERE m.campaign_id = w.campaign_id
                 AND m.template_id IS NOT NULL) AS messages,
             (SELECT t.status FROM whatsapp_campaign_messages m
                JOIN whatsapp_message_templates t ON t.id = m.template_id
               WHERE m.campaign_id = w.campaign_id
               ORDER BY m.position LIMIT 1) AS template_status,
             EXISTS (SELECT 1 FROM whatsapp_campaign_sources s
                      WHERE s.campaign_id = w.campaign_id
                        AND s.mode = 'include') AS has_people
        FROM whatsapp_campaigns w JOIN campaigns c ON c.id = w.campaign_id
       WHERE w.campaign_id IN
             (SELECT jsonb_array_elements_text(${JSON.stringify(campaignIds)}::jsonb)::uuid)
    `),
    loadCounts(db, campaignIds, { lastTime: true }),
  ]);
  const now = new Date();
  const turns = await loadNextTurns(
    db,
    res.rows.flatMap((r) =>
      r.status === 'active' && Number(r.messages) > 1 ? [r.id] : [],
    ),
    now,
  );
  return new Map(
    res.rows.map((r) => {
      const n = counts.get(r.id);
      const isPaused = r.status === 'paused';
      // Passed while it was paused: only "Continue" decides which is next.
      const time =
        isPaused && r.next_time && new Date(r.next_time) <= now
          ? null
          : r.next_time;
      const nextAt = time ?? (n && n.waiting > 0 ? null : turns.get(r.id));
      return [
        r.id,
        {
          messageCount: Number(r.messages),
          hasPeople: r.has_people,
          sendMode: r.send_mode,
          startAt: r.start_at ? new Date(r.start_at).toISOString() : null,
          repeat: r.repeat,
          nextAt: nextAt ? new Date(nextAt).toISOString() : null,
          approval:
            r.status === 'draft' && r.approval !== 'approved'
              ? r.approval
              : null,
          isInReview:
            r.template_status !== null &&
            toUiStatus(r.template_status) === 'in_review',
          plannedPeople: Number(r.planned_people),
          pauseReason: isPaused ? r.pause_reason : null,
          isAllowedAgain: isPaused && r.is_allowed_again,
          isStopped: r.is_stopped,
          progress: n
            ? {
                total: n.total,
                waiting: n.waiting,
                reached: n.reached,
                peopleReached: n.peopleReached,
                delivered: n.delivered,
                read: n.read,
                replied: n.replied,
                failed: n.failed,
                stoppedOffers: n.stoppedOffers,
                repliesWaiting: n.repliesWaiting,
              }
            : null,
        },
      ];
    }),
  );
}
