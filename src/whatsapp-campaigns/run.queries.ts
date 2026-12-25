// What the running of a campaign reads and writes about its people.
// Hand-written SQL: each step is one conditional statement, so two workers, a
// receipt and a user can meet on the same person without undoing each other.

import { sql, type SQL } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import type { PauseReason } from '../drizzle/schema/whatsapp-campaigns.schema';
import { loadLimitUse, type Tx } from './audience.queries';
import type { LoadedCampaign } from './campaign.repository';
import { owesFollowUps } from './follow-up.queries';
import { planDays } from './lib/day-plan';
import { hasComingTimes } from './times.queries';

type Db = DbType | Tx;

/** Meta's lowest limit, used until it tells us the real one. */
export const LOWEST_LIMIT = 250;

/** The account's daily limit as last heard; null = unlimited. */
export async function perDayOf(db: Db, wabaId: string): Promise<number | null> {
  const res = await db.execute<{
    per_day: number | null;
    is_unlimited: boolean;
  }>(sql`
    SELECT per_day, is_unlimited FROM whatsapp_accounts WHERE waba_id = ${wabaId}
  `);
  const row = res.rows[0];
  if (row?.is_unlimited) return null;
  return row?.per_day ?? LOWEST_LIMIT;
}

/** Locked, so a "Stop" under way is waited for before anyone is put back in line. */
export const openCampaign = (id: string): SQL => sql`
  SELECT status IN ('active', 'paused') AS is_open
    FROM campaigns WHERE id = ${id}::uuid FOR SHARE`;

export interface ListPerson {
  contactId: string;
  phone: string;
  name: string | null;
}

/** Writes the list: the people who wrote to us last go first. */
export async function insertPeople(
  tx: Tx,
  i: {
    workspaceId: string;
    campaignId: string;
    channelId: number;
    runId: string;
    messageId: string;
    people: ListPerson[];
  },
): Promise<void> {
  const people = i.people.map((p, n) => ({
    c: p.contactId,
    p: p.phone,
    n: p.name,
    o: n,
  }));
  await tx.execute(sql`
    INSERT INTO whatsapp_campaign_recipients
      (workspace_id, campaign_id, run_id, message_id, contact_id, phone_e164,
       name, send_order)
    SELECT ${i.workspaceId}::uuid, ${i.campaignId}::uuid, ${i.runId}::uuid,
           ${i.messageId}::uuid, g.c, g.p, g.n,
           row_number() OVER (ORDER BY v.last_at DESC NULLS LAST, g.o)
      FROM jsonb_to_recordset(${JSON.stringify(people)}::jsonb)
           AS g(c uuid, p text, n text, o int)
      LEFT JOIN (
        SELECT split_part(thread_key, ':', 3) AS digits, max(last_inbound_at) AS last_at
          FROM inbox_conversations
         WHERE workspace_id = ${i.workspaceId}::uuid
           AND channel_id = ${i.channelId}::int AND last_inbound_at IS NOT NULL
         GROUP BY 1
      ) v ON v.digits = substr(g.p, 2)
    ON CONFLICT DO NOTHING
  `);
}

/** Gives everyone still waiting the day they are expected to go. */
export async function planWaiting(
  db: Db,
  { campaign, wa }: LoadedCampaign,
  timeZone: string,
  now: Date,
): Promise<void> {
  const res = await db.execute<{ n: number; is_follow_up: boolean | null }>(sql`
    SELECT count(*)::int AS n, bool_and(m.position > 1) AS is_follow_up
      FROM whatsapp_campaign_recipients r
      JOIN whatsapp_campaign_messages m ON m.id = r.message_id
     WHERE r.campaign_id = ${campaign.id}::uuid AND r.state = 'waiting'`);
  const people = Number(res.rows[0]?.n ?? 0);
  if (people === 0) return;
  const perDay = await perDayOf(db, wa.wabaId);
  const { others, usedBefore } = await loadLimitUse(db, {
    workspaceId: campaign.workspaceId,
    wabaId: wa.wabaId,
    campaignId: campaign.id,
    startAt: now,
    perDay,
    timeZone,
    turn: wa.sendMode === 'repeat' ? 0 : res.rows[0]?.is_follow_up ? 2 : 1,
  });
  const isQuietOff = wa.quietOffUntil !== null && wa.quietOffUntil > now;
  const { days } = planDays({
    people,
    perDay,
    startAt: now,
    timeZone,
    quietHours: {
      ...wa.quietHours,
      enabled: wa.quietHours.enabled && !isQuietOff,
    },
    others,
    usedBefore,
    offerEnd: { on: null, at: null },
  });
  let before = 0;
  const ranges = days.map((d) => {
    const range = { d: d.date, a: before + 1, b: before + d.people };
    before += d.people;
    return range;
  });
  await db.execute(sql`
    UPDATE whatsapp_campaign_recipients r SET planned_on = g.d
      FROM (SELECT x.id, row_number() OVER (ORDER BY m.position, x.send_order, x.id) AS n
              FROM whatsapp_campaign_recipients x
              JOIN whatsapp_campaign_messages m ON m.id = x.message_id
             WHERE x.campaign_id = ${campaign.id}::uuid AND x.state = 'waiting') w
      JOIN jsonb_to_recordset(${JSON.stringify(ranges)}::jsonb)
           AS g(d date, a int, b int) ON w.n BETWEEN g.a AND g.b
     WHERE r.id = w.id AND r.planned_on IS DISTINCT FROM g.d
  `);
}

export interface PauseInput {
  reason: PauseReason;
  /** The message it is about, when it is about one. */
  messageId?: string | null;
  code?: number | null;
  until?: Date | null;
}

/** Only a campaign that is going can be paused, and only once. */
export async function markPaused(
  db: Db,
  id: string,
  i: PauseInput,
  now: Date,
): Promise<boolean> {
  const res = await db.execute(sql`
    WITH paused AS (
      UPDATE campaigns SET status = 'paused', updated_at = ${now.toISOString()}::timestamptz
       WHERE id = ${id}::uuid AND status IN ('active', 'scheduled')
      RETURNING id
    )
    UPDATE whatsapp_campaigns w
       SET paused_at = ${now.toISOString()}::timestamptz, pause_reason = ${i.reason},
           pause_code = ${i.code ?? null}::int,
           pause_message_id = ${i.messageId ?? null}::uuid,
           pause_until = ${i.until?.toISOString() ?? null}::timestamptz,
           allowed_again_at = NULL
      FROM paused WHERE w.campaign_id = paused.id
    RETURNING w.campaign_id
  `);
  return res.rows.length > 0;
}

/** Message `m` still says what was read. Our clock counts in milliseconds. */
export const isAsWritten = (i: { messageId: string; writtenAt: Date }): SQL =>
  sql`(m.id = ${i.messageId}::uuid
       AND date_trunc('milliseconds', m.updated_at) = ${i.writtenAt.toISOString()}::timestamptz)`;

/** Everyone still waiting, for one message or for all, is left out for good. */
export async function skipWaiting(
  db: Db,
  id: string,
  reason: 'campaign_stopped' | 'offer_ended' | 'next_time',
  message: { messageId: string; writtenAt: Date } | null = null,
): Promise<number> {
  const isMeant = message
    ? sql`message_id IN (SELECT m.id FROM whatsapp_campaign_messages m
                          WHERE ${isAsWritten(message)})`
    : sql`true`;
  const res = await db.execute(sql`
    UPDATE whatsapp_campaign_recipients
       SET state = 'skipped', reason = ${reason}, next_try_at = NULL
     WHERE campaign_id = ${id}::uuid AND state = 'waiting'
       AND ${isMeant}`);
  return res.rowCount ?? 0;
}

/**
 * Completes a campaign with nobody left to send to or to hear about, no
 * follow-up owed, and no time of a repeat to come. The last
 * messages get two minutes: Meta reports a refused payment or template then.
 */
export async function markFinished(
  db: Db,
  id: string,
  now: Date,
): Promise<{ people: number } | null> {
  const res = await db.execute<{ people: number }>(sql`
    WITH done AS (
      UPDATE campaigns c SET status = 'completed', updated_at = ${now.toISOString()}::timestamptz
       WHERE c.id = ${id}::uuid AND c.status IN ('active', 'scheduled')
         -- A repeat ends without a first message when every time was skipped.
         AND EXISTS (SELECT 1 FROM whatsapp_campaigns w
                      WHERE w.campaign_id = c.id
                        AND ((c.status = 'active' AND w.locked_at IS NOT NULL)
                          OR (w.send_mode = 'repeat' AND w.repeat_from IS NOT NULL))
                        AND (w.send_mode IS DISTINCT FROM 'repeat' OR w.stopped_at IS NOT NULL
                          OR NOT ${hasComingTimes(now)}))
         AND NOT ${owesFollowUps(now)}
         AND NOT EXISTS (
           SELECT 1 FROM whatsapp_campaign_recipients r
            WHERE r.campaign_id = c.id
              AND (r.state IN ('waiting', 'claimed', 'checking', 'held')
                   OR (r.state = 'sent' AND r.sent_at > ${now.toISOString()}::timestamptz - interval '2 minutes')))
      RETURNING c.id
    ), runs AS (
      UPDATE whatsapp_campaign_runs x SET finished_at = ${now.toISOString()}::timestamptz
        FROM done WHERE x.campaign_id = done.id AND x.finished_at IS NULL
         AND x.skipped_at IS NULL
    )
    SELECT (SELECT count(DISTINCT r.phone_e164)::int FROM whatsapp_campaign_recipients r
             WHERE r.campaign_id = done.id AND r.state IN ('sent', 'delivered', 'read')) AS people
      FROM done
  `);
  const row = res.rows[0];
  return row ? { people: Number(row.people) } : null;
}
