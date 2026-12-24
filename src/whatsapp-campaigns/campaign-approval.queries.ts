import { sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import type { CampaignApprovalDto } from './types/campaign-api.types';

/** Who asked and who decided, by name; null when nobody ever asked. */
export async function loadApproval(
  db: DbType,
  campaignId: string,
): Promise<CampaignApprovalDto | null> {
  type Row = Record<
    'asked' | 'approver' | 'decided',
    { id: string; name: string | null } | null
  > &
    Record<'asked_at' | 'reminded_at' | 'decided_at', Date | string | null> & {
      state: CampaignApprovalDto['state'];
      ask_note: string | null;
      decision_note: string | null;
    };
  const person = (column: string) => sql`(
    SELECT jsonb_build_object('id', u.id, 'name', u.name)
      FROM users u WHERE u.id = w.${sql.identifier(column)})`;
  const res = await db.execute<Row>(sql`
    SELECT w.approval AS state, w.ask_note, w.decision_note, w.asked_at,
           w.reminded_at, w.decided_at,
           ${person('asked_by_user_id')} AS asked,
           ${person('approver_user_id')} AS approver,
           ${person('decided_by_user_id')} AS decided
      FROM whatsapp_campaigns w
     WHERE w.campaign_id = ${campaignId}::uuid AND w.approval IS NOT NULL`);
  const r = res.rows[0];
  if (!r) return null;
  const iso = (v: Date | string | null) =>
    v ? new Date(v).toISOString() : null;
  return {
    state: r.state,
    askedBy: r.asked,
    askedAt: iso(r.asked_at),
    note: r.ask_note,
    approver: r.approver,
    remindedAt: iso(r.reminded_at),
    decidedBy: r.decided,
    decidedAt: iso(r.decided_at),
    decisionNote: r.decision_note,
  };
}
