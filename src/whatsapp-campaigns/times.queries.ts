// The times of a repeating campaign: one row of whatsapp_campaign_runs each.
// The next one always exists, so it can be skipped or changed before it goes.

import { sql, type SQL } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import type {
  SkipReason,
  WhatsAppCampaign,
} from '../drizzle/schema/whatsapp-campaigns.schema';
import type { Tx } from './audience.queries';
import { recordEvent } from './campaign-events';
import { openStart } from './lib/day-plan';
import { isTooLate, repeatTimes, type RepeatTime } from './lib/repeat-times';
import type { MessageRules } from './types/message-rules';

type Db = DbType | Tx;

export interface ComingTime {
  id: string;
  number: number;
  plannedAt: Date;
  rules: MessageRules | null;
}

const IS_COMING = sql`x.started_at IS NULL AND x.skipped_at IS NULL`;

/** The next time that is not skipped; null when none is left. */
export async function nextTime(
  db: Db,
  campaignId: string,
): Promise<ComingTime | null> {
  const res = await db.execute<{
    id: string;
    number: number;
    planned_at: Date | string;
    rules: MessageRules | null;
  }>(sql`
    SELECT x.id, x.number, x.planned_at, x.rules FROM whatsapp_campaign_runs x
     WHERE x.campaign_id = ${campaignId}::uuid AND ${IS_COMING}
     ORDER BY x.planned_at LIMIT 1`);
  const row = res.rows[0];
  return row
    ? {
        id: row.id,
        number: Number(row.number),
        plannedAt: new Date(row.planned_at),
        rules: row.rules,
      }
    : null;
}

export interface TimeToCome extends RepeatTime {
  /** Later than `at` in quiet hours. */
  plannedAt: Date;
  /** Its own words; null = those of the one before. */
  rules: MessageRules | null;
}

/**
 * Every time a launched repeat still has, also the ones without a row yet. One
 * that passed while the campaign was paused is not among them.
 */
export async function timesToCome(
  db: Db,
  { campaign, wa }: { campaign: { status: string }; wa: WhatsAppCampaign },
  timeZone: string,
  now: Date,
): Promise<TimeToCome[]> {
  const { repeat, repeatFrom } = wa;
  if (wa.sendMode !== 'repeat' || !repeat || !repeatFrom) return [];
  if (campaign.status === 'completed' || wa.stoppedAt) return [];
  const res = await db.execute<{
    number: number;
    planned_at: Date | string;
    is_gone: boolean;
    rules: MessageRules | null;
  }>(sql`
    SELECT x.number, x.planned_at, NOT (${IS_COMING}) AS is_gone, x.rules
      FROM whatsapp_campaign_runs x
     WHERE x.campaign_id = ${wa.campaignId}::uuid`);
  const runs = new Map(res.rows.map((r) => [Number(r.number), r]));
  return repeatTimes(repeat, repeatFrom, timeZone).flatMap((t) => {
    const run = runs.get(t.number);
    const plannedAt = run
      ? new Date(run.planned_at)
      : openStart(t.at, timeZone, wa.quietHours);
    return run?.is_gone || isTooLate(plannedAt, now, timeZone)
      ? []
      : [{ ...t, plannedAt, rules: run?.rules ?? null }];
  });
}

/**
 * Makes sure the next time exists and answers with it. Times that passed while
 * nothing could go are written down as missed; `missed` is the last of them.
 * The campaign must be locked.
 */
export async function planNextTime(
  tx: Tx,
  wa: Pick<
    WhatsAppCampaign,
    'campaignId' | 'repeat' | 'repeatFrom' | 'quietHours' | 'stoppedAt'
  >,
  timeZone: string,
  now: Date,
): Promise<{ next: ComingTime | null; missed: Date | null }> {
  const { campaignId, repeat, repeatFrom } = wa;
  // Ended by the user, and open again only to try someone again.
  if (wa.stoppedAt) return { next: null, missed: null };
  let missed: Date | null = null;
  const miss = async (at: Date) => {
    missed = at;
    await recordEvent(tx, campaignId, 'time_skipped', {
      reason: 'missed',
      at: at.toISOString(),
    });
  };
  for (;;) {
    const next = await nextTime(tx, campaignId);
    if (!next) break;
    if (!isTooLate(next.plannedAt, now, timeZone)) return { next, missed };
    await skipTime(tx, next.id, 'missed', now);
    await miss(next.plannedAt);
  }
  if (!repeat || !repeatFrom) return { next: null, missed };
  const res = await tx.execute<{ last: number }>(sql`
    SELECT coalesce(max(number), 0)::int AS last FROM whatsapp_campaign_runs
     WHERE campaign_id = ${campaignId}::uuid`);
  const last = Number(res.rows[0]?.last ?? 0);
  for (const t of repeatTimes(repeat, repeatFrom, timeZone)) {
    if (t.number <= last) continue;
    const plannedAt = openStart(t.at, timeZone, wa.quietHours);
    const isMissed = isTooLate(plannedAt, now, timeZone);
    await tx.execute(sql`
      INSERT INTO whatsapp_campaign_runs
        (campaign_id, number, planned_at, skipped_at, skip_reason)
      VALUES (${campaignId}::uuid, ${t.number}::int, ${plannedAt.toISOString()}::timestamptz,
              ${isMissed ? now.toISOString() : null}::timestamptz, ${isMissed ? 'missed' : null})`);
    if (!isMissed) return { next: await nextTime(tx, campaignId), missed };
    await miss(plannedAt);
  }
  return { next: null, missed };
}

export async function skipTime(
  tx: Tx,
  runId: string,
  reason: SkipReason,
  now: Date,
): Promise<void> {
  await tx.execute(sql`
    UPDATE whatsapp_campaign_runs x
       SET skipped_at = ${now.toISOString()}::timestamptz, skip_reason = ${reason}
     WHERE x.id = ${runId}::uuid AND ${IS_COMING}`);
}

/** Times that haven't started and weren't skipped: the end, or a new schedule. */
export async function dropComingTimes(
  tx: Tx,
  campaignId: string,
): Promise<void> {
  await tx.execute(sql`
    DELETE FROM whatsapp_campaign_runs x
     WHERE x.campaign_id = ${campaignId}::uuid AND ${IS_COMING}`);
}

/**
 * For a WHERE on `campaigns c`: a repeat with a time still to come. One the
 * user skipped can be brought back until it has passed, so it counts too.
 */
export const hasComingTimes = (now: Date): SQL => sql`
  EXISTS (SELECT 1 FROM whatsapp_campaign_runs x
           WHERE x.campaign_id = c.id AND x.started_at IS NULL
             AND (x.skipped_at IS NULL
                  OR (x.skip_reason = 'user' AND x.planned_at > ${now.toISOString()}::timestamptz)))`;

/** Times whose people have all been sent to and heard about. */
export async function finishTimes(db: Db, now: Date): Promise<void> {
  const at = sql`${now.toISOString()}::timestamptz`;
  await db.execute(sql`
    UPDATE whatsapp_campaign_runs x SET finished_at = ${at}
      FROM whatsapp_campaigns w
     WHERE w.campaign_id = x.campaign_id AND w.send_mode = 'repeat'
       AND x.started_at IS NOT NULL AND x.finished_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM whatsapp_campaign_recipients r
          WHERE r.run_id = x.id
            AND (r.state IN ('waiting', 'claimed', 'checking', 'held')
                 OR (r.state = 'sent' AND r.sent_at > ${at} - interval '2 minutes')))`);
}

export interface Reminder {
  campaignId: string;
  at: Date;
  timeZone: string | null;
  people: number;
  /** What it says when nobody changes it. */
  rules: MessageRules;
}

/**
 * Tomorrow's times nobody has touched, each once. Not for one that was
 * launched just before: its words are fresh.
 */
export async function takeReminders(db: Db, now: Date): Promise<Reminder[]> {
  const at = sql`${now.toISOString()}::timestamptz`;
  const res = await db.execute<{
    campaign_id: string;
    planned_at: Date | string;
    timezone: string | null;
    people: number;
    rules: MessageRules;
  }>(sql`
    UPDATE whatsapp_campaign_runs x SET reminded_at = ${at}
      FROM whatsapp_campaigns w
      JOIN campaigns c ON c.id = w.campaign_id AND c.status IN ('scheduled', 'active')
      JOIN workspace ws ON ws.id = c.workspace_id AND ws.deleted_at IS NULL
     WHERE w.campaign_id = x.campaign_id AND w.send_mode = 'repeat'
       AND ${IS_COMING} AND x.reminded_at IS NULL AND x.rules IS NULL
       AND x.planned_at BETWEEN ${at} + interval '2 hours' AND ${at} + interval '24 hours'
       AND c.launched_at < x.planned_at - interval '48 hours'
    RETURNING x.campaign_id, x.planned_at, ws.timezone, w.planned_people AS people,
              (SELECT m.rules FROM whatsapp_campaign_messages m
                WHERE m.campaign_id = x.campaign_id ORDER BY m.position LIMIT 1) AS rules`);
  return res.rows.map((r) => ({
    campaignId: r.campaign_id,
    at: new Date(r.planned_at),
    timeZone: r.timezone,
    people: Number(r.people),
    rules: r.rules,
  }));
}
