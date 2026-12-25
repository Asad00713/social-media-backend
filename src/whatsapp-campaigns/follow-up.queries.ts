// Follow-ups: who is next, and when. A person's row for message 2 is made when
// their turn comes, so what they did since message 1 decides, not a guess made
// at the start. The same statement says who can still get one: while there is
// anyone, the campaign isn't finished.

import { sql, type SQL } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import type { Tx } from './audience.queries';
import { isUsNumber } from './lib/audience';

type Db = DbType | Tx;

// People are looked up by phone, never by message or run: just after a message
// began, Postgres still thinks nobody has it, and would read all its people
// again for each one. IS NOT DISTINCT FROM keeps those two out of the index.

/**
 * `r`'s person wrote back since any message of this run. The Inbox is asked
 * too: an answer a week later, or to nothing in particular, is an answer.
 */
export const HAS_ANSWERED: SQL = sql`
  EXISTS (SELECT 1 FROM whatsapp_campaign_recipients a
           WHERE a.workspace_id = r.workspace_id AND a.phone_e164 = r.phone_e164
             AND a.run_id IS NOT DISTINCT FROM r.run_id
             AND (a.replied_at IS NOT NULL OR EXISTS (
               SELECT 1 FROM inbox_conversations ic
                WHERE ic.workspace_id = a.workspace_id AND ic.thread_key = a.thread_key
                  AND ic.last_inbound_at > a.sent_at)))`;

const HAS_STOPPED: SQL = sql`
  EXISTS (SELECT 1 FROM whatsapp_marketing_stops s
           WHERE s.waba_id = w.waba_id AND s.phone_e164 = r.phone_e164)`;

/** Counted per person, from the day they got the message before. */
const DUE_AT: SQL = sql`
  (coalesce(r.delivered_at, r.sent_at) + make_interval(days => n.gap_days))`;

/** The campaign had finished by their turn, and "Try again" opened it since. */
const IS_TURN_OVER: SQL = sql`coalesce(${DUE_AT} <= w.reopened_at, false)`;

/** `r` got message m; `n` comes after it. */
const PAIRS: SQL = sql`
  whatsapp_campaign_messages n
  JOIN whatsapp_campaigns w ON w.campaign_id = n.campaign_id
  JOIN whatsapp_campaign_messages m
    ON m.campaign_id = n.campaign_id AND m.position = n.position - 1
  JOIN whatsapp_campaign_recipients r
    ON r.message_id = m.id AND r.state IN ('sent', 'delivered', 'read')`;

/** `x` is `r`'s person's row for n. */
const IS_NEXT: SQL = sql`
  (x.workspace_id = r.workspace_id AND x.phone_e164 = r.phone_e164
   AND x.run_id IS NOT DISTINCT FROM r.run_id
   AND x.message_id IS NOT DISTINCT FROM n.id)`;

const HAS_NEXT: SQL = sql`
  EXISTS (SELECT 1 FROM whatsapp_campaign_recipients x WHERE ${IS_NEXT})`;

const IS_IN_GROUP: SQL = sql`
  (r.state <> 'sent' AND (n.goes_to = 'no_reply' OR r.state = 'read'))`;

/**
 * Can still get `n`. Someone who hasn't got or read the message before has
 * until their turn; after that they no longer keep the campaign open, but get
 * it when they do so while it is.
 */
const isComing = (now: Date): SQL => sql`
  w.stopped_at IS NULL AND NOT ${IS_TURN_OVER}
  AND NOT ${HAS_NEXT} AND NOT ${HAS_ANSWERED} AND NOT ${HAS_STOPPED}
  AND (${IS_IN_GROUP} OR ${DUE_AT} > ${now.toISOString()}::timestamptz)`;

/** For a WHERE on `campaigns c`: someone can still get a follow-up. */
export const owesFollowUps = (now: Date): SQL => sql`
  EXISTS (SELECT 1 FROM ${PAIRS} WHERE n.campaign_id = c.id AND ${isComing(now)})`;

/** Follow-ups of campaigns that are going. */
export async function openFollowUps(db: DbType): Promise<string[]> {
  const res = await db.execute<{ id: string }>(sql`
    SELECT n.id FROM whatsapp_campaign_messages n
      JOIN campaigns c ON c.id = n.campaign_id AND c.status = 'active'
      JOIN whatsapp_campaigns w ON w.campaign_id = c.id AND w.stopped_at IS NULL
     WHERE n.position > 1
     ORDER BY w.locked_at, n.position`);
  return res.rows.map((r) => r.id);
}

/** People put in line at once: a big list doesn't hold a lock for long. */
const DUE_BATCH = 2000;

/** Puts everyone whose turn for this one has come in line. Twice changes nothing. */
export async function addDueFollowUps(
  db: DbType,
  messageId: string,
  now: Date,
): Promise<void> {
  while ((await addDueBatch(db, messageId, now)) === DUE_BATCH);
}

function addDueBatch(
  db: DbType,
  messageId: string,
  now: Date,
): Promise<number> {
  return db.transaction(async (tx) => {
    const res = await tx.execute<{
      id: string;
      phone: string;
      is_marketing: boolean;
    }>(sql`
      WITH added AS (
        INSERT INTO whatsapp_campaign_recipients
          (workspace_id, campaign_id, run_id, message_id, contact_id,
           phone_e164, name, send_order)
        SELECT r.workspace_id, r.campaign_id, r.run_id, n.id, r.contact_id,
               r.phone_e164, r.name, r.send_order
          FROM ${PAIRS}
          JOIN campaigns c ON c.id = n.campaign_id AND c.status = 'active'
         WHERE n.id = ${messageId}::uuid AND n.position > 1 AND w.stopped_at IS NULL
           AND NOT ${IS_TURN_OVER} AND ${DUE_AT} <= ${now.toISOString()}::timestamptz
           AND ${IS_IN_GROUP}
           AND NOT ${HAS_NEXT} AND NOT ${HAS_ANSWERED} AND NOT ${HAS_STOPPED}
         LIMIT ${DUE_BATCH}::int
        ON CONFLICT DO NOTHING
        RETURNING id, phone_e164, message_id
      )
      SELECT a.id, a.phone_e164 AS phone,
             coalesce(t.category <> 'UTILITY', true) AS is_marketing
        FROM added a JOIN whatsapp_campaign_messages m ON m.id = a.message_id
        LEFT JOIN whatsapp_message_templates t ON t.id = m.template_id`);
    // The first message may have been of a kind Meta does deliver there.
    await skipUs(
      tx,
      res.rows.filter((r) => r.is_marketing),
    );
    return res.rows.length;
  });
}

/** Meta delivers no marketing to United States numbers. */
export async function skipUs(
  tx: Tx,
  people: { id: string; phone: string }[],
): Promise<void> {
  const ids = people.filter((p) => isUsNumber(p.phone)).map((p) => p.id);
  if (ids.length === 0) return;
  await tx.execute(sql`
    UPDATE whatsapp_campaign_recipients
       SET state = 'skipped', reason = 'us_number', next_try_at = NULL
     WHERE state = 'waiting'
       AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::uuid)`);
}

export interface ComingFollowUps {
  /** People by the day it is their turn (yyyy-MM-dd). */
  due: Record<string, number>;
  /** The first of them. */
  firstAt: Date | null;
}

/** Who can still get each follow-up, by the message's position. */
export async function loadComing(
  db: Db,
  id: string,
  now: Date,
  timeZone: string,
): Promise<Map<number, ComingFollowUps>> {
  const res = await db.execute<{
    position: number;
    day: string;
    people: number;
    first_at: Date | string;
  }>(sql`
    SELECT n.position, (${DUE_AT} AT TIME ZONE ${timeZone})::date::text AS day,
           count(*)::int AS people, min(${DUE_AT}) AS first_at
      FROM ${PAIRS}
     WHERE n.campaign_id = ${id}::uuid AND ${isComing(now)}
     GROUP BY 1, 2 ORDER BY 1, 2`);
  const coming = new Map<number, ComingFollowUps>();
  for (const r of res.rows) {
    const at = new Date(r.first_at);
    const c = coming.get(Number(r.position)) ?? { due: {}, firstAt: null };
    c.due[r.day] = Number(r.people);
    if (c.firstAt === null || at < c.firstAt) c.firstAt = at;
    coming.set(Number(r.position), c);
  }
  return coming;
}

/** When the next person's turn comes, by campaign; past = with the next sweep. */
export async function loadNextTurns(
  db: Db,
  campaignIds: string[],
  now: Date,
): Promise<Map<string, Date>> {
  if (campaignIds.length === 0) return new Map();
  const res = await db.execute<{ id: string; at: Date | string }>(sql`
    SELECT n.campaign_id AS id, min(${DUE_AT}) AS at
      FROM ${PAIRS}
     WHERE n.campaign_id IN
           (SELECT jsonb_array_elements_text(${JSON.stringify(campaignIds)}::jsonb)::uuid)
       AND ${isComing(now)}
     GROUP BY 1`);
  return new Map(res.rows.map((r) => [r.id, new Date(r.at)]));
}

export interface FollowUpPeople {
  /** Got the message before. */
  got: number;
  /** Of those, who doesn't get this one, and why. */
  replied: number;
  stopped: number;
  notRead: number;
  /** Removed, another campaign just before, the campaign was ended, and the like. */
  other: number;
  /** Has it, is in line for it, or can still get it. */
  gets: number;
}

/** "Who gets message 2", by the message's id. */
export async function loadFollowUpPeople(
  db: Db,
  id: string,
  now: Date,
): Promise<Map<string, FollowUpPeople>> {
  const res = await db.execute<
    { id: string } & Record<keyof FollowUpPeople, number>
  >(sql`
    SELECT id, count(*)::int AS got,
           (count(*) FILTER (WHERE why = 'replied'))::int AS replied,
           (count(*) FILTER (WHERE why = 'stopped'))::int AS stopped,
           (count(*) FILTER (WHERE why = 'not_read'))::int AS "notRead",
           (count(*) FILTER (WHERE why = 'other'))::int AS other,
           (count(*) FILTER (WHERE why IS NULL))::int AS gets
      FROM (
        SELECT n.id,
               CASE
                 WHEN x.state IS NOT NULL AND x.state <> 'skipped' THEN NULL
                 WHEN x.reason = 'replied' OR ${HAS_ANSWERED} THEN 'replied'
                 WHEN x.reason = 'stopped' OR ${HAS_STOPPED} THEN 'stopped'
                 WHEN x.state = 'skipped' OR (x.state IS NULL AND w.stopped_at IS NOT NULL)
                 THEN 'other'
                 WHEN NOT ${IS_IN_GROUP}
                      AND ${DUE_AT} <= ${now.toISOString()}::timestamptz THEN 'not_read'
                 -- Read it, or got it, after the campaign was over.
                 WHEN x.state IS NULL AND (c.status = 'completed' OR ${IS_TURN_OVER})
                 THEN CASE n.goes_to WHEN 'read_no_reply' THEN 'not_read' ELSE 'other' END
               END AS why
          FROM ${PAIRS}
          JOIN campaigns c ON c.id = n.campaign_id
          LEFT JOIN whatsapp_campaign_recipients x ON ${IS_NEXT}
         WHERE n.campaign_id = ${id}::uuid AND r.state <> 'sent') g
     GROUP BY id`);
  return new Map(
    res.rows.map(({ id: messageId, ...n }) => [
      messageId,
      {
        got: Number(n.got),
        replied: Number(n.replied),
        stopped: Number(n.stopped),
        notRead: Number(n.notRead),
        other: Number(n.other),
        gets: Number(n.gets),
      },
    ]),
  );
}

/**
 * The first message somebody can still get, Infinity for none: it and all after
 * it have to be fit to send when a started campaign goes on.
 */
export async function firstOpenPosition(
  db: Db,
  id: string,
  now: Date,
): Promise<number> {
  const res = await db.execute<{ first: number | null }>(sql`
    SELECT least(
      (SELECT min(m.position) FROM whatsapp_campaign_messages m
        WHERE m.campaign_id = ${id}::uuid AND EXISTS (
          SELECT 1 FROM whatsapp_campaign_recipients r
           WHERE r.campaign_id = ${id}::uuid AND r.message_id = m.id AND r.state = 'waiting')),
      (SELECT min(n.position) FROM ${PAIRS}
        WHERE n.campaign_id = ${id}::uuid AND ${isComing(now)})) AS first`);
  const first = res.rows[0]?.first;
  return first === null || first === undefined ? Infinity : Number(first);
}
