// What a campaign's report reads. Counts are of messages, one per person; a
// follow-up or the next time of a repeat is another one.

import { sql, type SQL } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import type { RecipientState } from '../drizzle/schema/whatsapp-campaigns.schema';
import { sharedAccounts } from './audience.queries';
import type { FailedGroup } from './lib/report';
import { META_LIMIT_REST_MS } from './lib/send-outcome';

export interface PeopleCounts {
  total: number;
  /** Not sent yet, or no answer from Meta yet. */
  waiting: number;
  /** Of those waiting: Meta took it and holds it back, to see how others react. */
  held: number;
  /** Meta took the message. */
  reached: number;
  delivered: number;
  read: number;
  replied: number;
  failed: number;
  /** Left out after the start: removed, stopped, or the campaign ended. */
  skipped: number;
  /** Asked for no more offers after this message. */
  stoppedOffers: number;
}

/** A campaign, one of its messages, or one time of a repeat. */
export interface Scope {
  id: string;
  messageId?: string;
  runId?: string;
}

/** A filter on `whatsapp_campaign_recipients r`. */
const inScope = ({ id, messageId, runId }: Scope): SQL => sql`
  r.campaign_id = ${id}::uuid
  ${messageId ? sql`AND r.message_id = ${messageId}::uuid` : sql``}
  ${runId ? sql`AND r.run_id = ${runId}::uuid` : sql``}`;

/** Each is a filter on `whatsapp_campaign_recipients r`. */
const IS_REACHED = sql`r.state IN ('sent', 'delivered', 'read')`;
const IS_DELIVERED = sql`(r.state IN ('delivered', 'read') OR r.replied_at IS NOT NULL)`;
// Someone with read receipts off can still answer.
const IS_READ = sql`(r.state = 'read' OR r.replied_at IS NOT NULL)`;

/** Someone answered and nobody has written back, while we still can. */
export const isReplyWaiting: SQL = sql`
  (r.replied_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM inbox_conversations ic
     WHERE ic.workspace_id = r.workspace_id AND ic.thread_key = r.thread_key
       AND ic.status = 'open' AND NOT ic.last_from_me
       AND ic.reply_window_closes_at > now()))`;

export interface Counts extends PeopleCounts {
  repliesWaiting: number;
  /** Different people Meta took a message for. */
  peopleReached: number;
}

async function countBy(
  db: DbType,
  by: SQL,
  where: SQL,
): Promise<Map<string, Counts>> {
  const res = await db.execute<Record<keyof Counts, number> & { id: string }>(
    sql`
    SELECT ${by} AS id, count(*)::int AS total,
           (count(*) FILTER (WHERE r.state IN ('waiting', 'claimed', 'checking', 'held')))::int AS waiting,
           (count(*) FILTER (WHERE r.state = 'held'))::int AS held,
           (count(*) FILTER (WHERE ${IS_REACHED}))::int AS reached,
           (count(*) FILTER (WHERE ${IS_DELIVERED}))::int AS delivered,
           (count(*) FILTER (WHERE ${IS_READ}))::int AS read,
           (count(*) FILTER (WHERE r.replied_at IS NOT NULL))::int AS replied,
           (count(*) FILTER (WHERE r.state = 'failed'))::int AS failed,
           (count(*) FILTER (WHERE r.state = 'skipped'))::int AS skipped,
           (count(*) FILTER (WHERE r.stopped_at IS NOT NULL))::int AS "stoppedOffers",
           -- One chat, however many of the messages were answered in it.
           (count(DISTINCT r.thread_key) FILTER (WHERE ${isReplyWaiting}))::int AS "repliesWaiting",
           (count(DISTINCT r.phone_e164) FILTER (WHERE ${IS_REACHED}))::int AS "peopleReached"
      FROM whatsapp_campaign_recipients r
     WHERE ${where}
     GROUP BY 1`,
  );
  return new Map(
    res.rows.map(({ id, ...n }) => [
      id,
      Object.fromEntries(
        Object.entries(n).map(([k, v]) => [k, Number(v)]),
      ) as unknown as Counts,
    ]),
  );
}

/** `lastTime`: of a repeating campaign only the last one that started. */
export const loadCounts = (
  db: DbType,
  campaignIds: string[],
  i: { lastTime: boolean } = { lastTime: false },
): Promise<Map<string, Counts>> =>
  countBy(
    db,
    sql`r.campaign_id`,
    sql`r.campaign_id IN
          (SELECT jsonb_array_elements_text(${JSON.stringify(campaignIds)}::jsonb)::uuid)
        ${
          i.lastTime
            ? sql`AND NOT EXISTS (
                SELECT 1 FROM whatsapp_campaign_runs x
                  JOIN whatsapp_campaign_runs y
                    ON y.campaign_id = x.campaign_id AND y.started_at > x.started_at
                 WHERE x.id = r.run_id)`
            : sql``
        }`,
  );

export const loadCountsByRun = (db: DbType, id: string) =>
  countBy(db, sql`r.run_id`, inScope({ id }));

export const loadCountsByMessage = (db: DbType, scope: Scope) =>
  countBy(db, sql`r.message_id`, inScope(scope));

export const loadScopeCounts = async (
  db: DbType,
  scope: Scope,
): Promise<Counts | null> =>
  (await countBy(db, sql`r.campaign_id`, inScope(scope))).get(scope.id) ?? null;

/** When the first of the waiting replies can no longer be answered freely. */
export async function firstReplyCloses(
  db: DbType,
  scope: Scope,
): Promise<string | null> {
  const res = await db.execute<{ at: Date | string | null }>(sql`
    SELECT min(ic.reply_window_closes_at) AS at
      FROM whatsapp_campaign_recipients r
      JOIN inbox_conversations ic
        ON ic.workspace_id = r.workspace_id AND ic.thread_key = r.thread_key
     WHERE ${inScope(scope)} AND ${isReplyWaiting}`);
  const at = res.rows[0]?.at;
  return at ? new Date(at).toISOString() : null;
}

export interface ReportDay {
  date: string;
  /** Went that day. */
  sent: number;
  /** Still to go, on the day they are expected. */
  waiting: number;
  /** Of those waiting, how many are follow-ups. */
  followUps: number;
}

export async function loadDays(
  db: DbType,
  scope: Scope,
  timeZone: string,
): Promise<ReportDay[]> {
  const res = await db.execute<{
    day: string;
    sent: number;
    waiting: number;
  }>(sql`
    SELECT day::text AS day, sum(sent)::int AS sent, sum(waiting)::int AS waiting
      FROM (
        SELECT (r.sent_at AT TIME ZONE ${timeZone})::date AS day, 1 AS sent, 0 AS waiting
          FROM whatsapp_campaign_recipients r
         WHERE ${inScope(scope)} AND r.sent_at IS NOT NULL
        UNION ALL
        SELECT r.planned_on, 0, 1 FROM whatsapp_campaign_recipients r
         WHERE ${inScope(scope)} AND r.state = 'waiting' AND r.planned_on IS NOT NULL
      ) d
     GROUP BY day ORDER BY day`);
  return res.rows.map((r) => ({
    date: r.day,
    sent: Number(r.sent),
    waiting: Number(r.waiting),
    followUps: 0,
  }));
}

/** 24 numbers: how many read it in each hour of the day. */
export async function loadReadHours(
  db: DbType,
  scope: Scope,
  timeZone: string,
): Promise<number[]> {
  const res = await db.execute<{ hour: number; n: number }>(sql`
    SELECT extract(hour FROM r.read_at AT TIME ZONE ${timeZone})::int AS hour,
           count(*)::int AS n
      FROM whatsapp_campaign_recipients r
     WHERE ${inScope(scope)} AND r.read_at IS NOT NULL
     GROUP BY 1`);
  const hours = Array.from({ length: 24 }, () => 0);
  for (const r of res.rows) hours[Number(r.hour)] = Number(r.n);
  return hours;
}

export async function loadFailed(
  db: DbType,
  scope: Scope,
  now: Date,
): Promise<FailedGroup[]> {
  const restedBy = new Date(now.getTime() - META_LIMIT_REST_MS).toISOString();
  const res = await db.execute<{
    reason: string;
    people: number;
    last: Date | string;
    resting: number;
  }>(sql`
    SELECT coalesce(reason, 'other') AS reason, count(*)::int AS people,
           max(coalesce(failed_at, claimed_at, created_at)) AS last,
           count(*) FILTER (WHERE failed_at > ${restedBy}::timestamptz)::int AS resting
      FROM whatsapp_campaign_recipients r
     WHERE ${inScope(scope)} AND r.state = 'failed'
     GROUP BY 1`);
  return res.rows.map((r) => ({
    reason: r.reason,
    people: Number(r.people),
    lastFailedAt: new Date(r.last),
    resting: Number(r.resting),
  }));
}

export interface BilledMessage {
  phone: string;
  messageId: string;
  category: 'MARKETING' | 'UTILITY';
  /** The day it went: prices change with the quarter. */
  day: string;
}

/** What Meta bills for. */
export async function loadBilled(
  db: DbType,
  scope: Scope,
  timeZone: string,
): Promise<BilledMessage[]> {
  const res = await db.execute<{
    phone: string;
    message_id: string;
    is_utility: boolean;
    day: string;
  }>(sql`
    SELECT r.phone_e164 AS phone, r.message_id,
           coalesce(t.category = 'UTILITY', false) AS is_utility,
           (coalesce(r.sent_at, r.delivered_at, r.replied_at, r.created_at)
             AT TIME ZONE ${timeZone})::date::text AS day
      FROM whatsapp_campaign_recipients r
      LEFT JOIN whatsapp_message_templates t ON t.id = r.template_id
     WHERE ${inScope(scope)} AND ${IS_DELIVERED}`);
  return res.rows.map((r) => ({
    phone: r.phone,
    messageId: r.message_id,
    category: r.is_utility ? 'UTILITY' : 'MARKETING',
    day: r.day,
  }));
}

/** When each message went, first and last, by its id. */
export async function loadSpans(
  db: DbType,
  scope: Scope,
): Promise<Map<string, { first: string; last: string }>> {
  const res = await db.execute<{
    id: string;
    first: Date | string;
    last: Date | string;
  }>(sql`
    SELECT r.message_id AS id, min(r.sent_at) AS first, max(r.sent_at) AS last
      FROM whatsapp_campaign_recipients r
     WHERE ${inScope(scope)} AND r.sent_at IS NOT NULL
     GROUP BY 1`);
  return new Map(
    res.rows.map((r) => [
      r.id,
      {
        first: new Date(r.first).toISOString(),
        last: new Date(r.last).toISOString(),
      },
    ]),
  );
}

export interface CampaignEventDto {
  type: string;
  at: string;
  data: Record<string, unknown>;
  /** Null when Meta or Schedura did it. */
  by: { id: string; name: string | null } | null;
  /** Who got a notification about it. */
  told: { id: string; name: string | null }[];
}

export async function loadEvents(
  db: DbType,
  id: string,
): Promise<CampaignEventDto[]> {
  const res = await db.execute<{
    type: string;
    at: Date | string;
    data: Record<string, unknown>;
    user_id: string | null;
    user_name: string | null;
    told: { id: string; name: string | null }[] | null;
  }>(sql`
    SELECT e.type, e.created_at AS at, e.data - 'told' AS data,
           u.id AS user_id, u.name AS user_name,
           (SELECT jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name) ORDER BY x.n)
              FROM jsonb_array_elements_text(e.data->'told') WITH ORDINALITY x(id, n)
              JOIN users t ON t.id = x.id::uuid) AS told
      FROM whatsapp_campaign_events e LEFT JOIN users u ON u.id = e.actor_user_id
     WHERE e.campaign_id = ${id}::uuid
     ORDER BY e.created_at, e.id LIMIT 500`);
  return res.rows.map((r) => ({
    type: r.type,
    at: new Date(r.at).toISOString(),
    data: r.data,
    by: r.user_id ? { id: r.user_id, name: r.user_name } : null,
    told: r.told ?? [],
  }));
}

/** When the oldest message leaves the moving 24 hours, freeing a place. */
export async function limitFreeAt(
  db: DbType,
  wabaId: string,
  now: Date,
): Promise<Date | null> {
  const res = await db.execute<{ at: Date | string | null }>(sql`
    SELECT min(last_at) + interval '24 hours' AS at FROM (
      SELECT max(sent_at) AS last_at FROM whatsapp_send_ledger
       WHERE limit_key IN (${sharedAccounts(wabaId)})
         AND sent_at > ${now.toISOString()}::timestamptz - interval '24 hours'
       GROUP BY phone_e164) l`);
  const at = res.rows[0]?.at;
  return at ? new Date(at) : null;
}

export const RESULT_TABS = [
  'all',
  'read',
  'replied',
  'not_delivered',
  'stopped',
] as const;
export type ResultTab = (typeof RESULT_TABS)[number];

const TABS: Record<ResultTab, SQL> = {
  all: sql`true`,
  read: IS_READ,
  replied: sql`r.replied_at IS NOT NULL`,
  not_delivered: sql`r.state = 'failed'`,
  stopped: sql`r.stopped_at IS NOT NULL`,
};

const escapeLike = (v: string) => v.replace(/[\\%_]/g, '\\$&');

function resultsWhere(
  scope: Scope,
  tab: ResultTab,
  q: string | undefined,
): SQL {
  const term = (q ?? '').trim();
  if (term === '') return sql`${inScope(scope)} AND ${TABS[tab]}`;
  const digits = /[a-z]/i.test(term)
    ? ''
    : term.replace(/\D/g, '').replace(/^0+/, '');
  return sql`${inScope(scope)} AND ${TABS[tab]}
    AND (coalesce(p.name, r.name) ILIKE ${`%${escapeLike(term)}%`}
      ${digits ? sql`OR r.phone_e164 LIKE ${`%${digits}%`}` : sql``})`;
}

export interface ResultPerson {
  id: string;
  /** Which of the campaign's messages this is about, 1 for the first. */
  position: number;
  /** Which time of a repeat; 1 in any other campaign. */
  number: number;
  /** Null when the contact was deleted. */
  contactId: string | null;
  name: string | null;
  phone: string;
  state: RecipientState;
  reason: string | null;
  /** Still waiting: the day they are expected to get it (yyyy-MM-dd). */
  plannedOn: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  repliedAt: string | null;
  failedAt: string | null;
  stoppedAt: string | null;
  /** The first words they wrote back. */
  reply: string | null;
  /** Their chat in the Inbox. */
  conversationId: string | null;
}

/**
 * Who replied last comes first. Replies after `asOf` don't move anyone, so the
 * next page starts where the last one ended while replies keep coming in.
 */
export async function loadResults(
  db: DbType,
  scope: Scope,
  i: { tab: ResultTab; q?: string; offset: number; limit: number; asOf: Date },
): Promise<{ items: ResultPerson[]; total: number }> {
  const where = resultsWhere(scope, i.tab, i.q);
  type Row = Record<
    | 'sent_at'
    | 'delivered_at'
    | 'read_at'
    | 'replied_at'
    | 'failed_at'
    | 'stopped_at',
    Date | string | null
  > & {
    id: string;
    position: number;
    number: number;
    contact_id: string | null;
    name: string | null;
    phone: string;
    state: RecipientState;
    reason: string | null;
    planned_on: string | null;
    reply: string | null;
    conversation_id: string | null;
  };
  const [rows, count] = await Promise.all([
    db.execute<Row>(sql`
      SELECT r.id, m.position, u.number, r.contact_id, coalesce(p.name, r.name) AS name,
             r.phone_e164 AS phone, r.state, r.reason, r.sent_at,
             CASE WHEN r.state = 'waiting' THEN r.planned_on::text END AS planned_on,
             r.delivered_at, r.read_at, r.replied_at, r.failed_at, r.stopped_at,
             ic.id AS conversation_id, a.text AS reply
        FROM whatsapp_campaign_recipients r
        JOIN whatsapp_campaign_messages m ON m.id = r.message_id
        JOIN whatsapp_campaign_runs u ON u.id = r.run_id
        LEFT JOIN contacts p ON p.id = r.contact_id
        LEFT JOIN inbox_conversations ic
          ON ic.workspace_id = r.workspace_id AND ic.thread_key = r.thread_key
        LEFT JOIN LATERAL (
          SELECT left(x.text, 300) AS text FROM inbox_items x
           WHERE r.replied_at IS NOT NULL AND x.workspace_id = r.workspace_id
             AND x.thread_key = r.thread_key AND NOT x.from_me
             AND x.platform_created_at >= r.sent_at - interval '1 minute'
           ORDER BY x.platform_created_at LIMIT 1) a ON true
       WHERE ${where}
       ORDER BY CASE WHEN r.replied_at <= ${i.asOf.toISOString()}::timestamptz
                     THEN r.replied_at END DESC NULLS LAST,
                u.number DESC, m.position, r.send_order, r.id
       LIMIT ${i.limit}::int OFFSET ${i.offset}::int`),
    db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM whatsapp_campaign_recipients r
        LEFT JOIN contacts p ON p.id = r.contact_id
       WHERE ${where}`),
  ]);
  const iso = (v: Date | string | null) =>
    v ? new Date(v).toISOString() : null;
  return {
    total: Number(count.rows[0]?.n ?? 0),
    items: rows.rows.map((r) => ({
      id: r.id,
      position: Number(r.position),
      number: Number(r.number),
      contactId: r.contact_id,
      name: r.name,
      phone: r.phone,
      state: r.state,
      reason: r.reason,
      plannedOn: r.planned_on,
      sentAt: iso(r.sent_at),
      deliveredAt: iso(r.delivered_at),
      readAt: iso(r.read_at),
      repliedAt: iso(r.replied_at),
      failedAt: iso(r.failed_at),
      stoppedAt: iso(r.stopped_at),
      reply: r.reply,
      conversationId: r.conversation_id,
    })),
  };
}

export async function contactsOfTab(
  db: DbType,
  scope: Scope,
  tab: ResultTab,
): Promise<string[]> {
  const res = await db.execute<{ id: string }>(sql`
    SELECT DISTINCT p.id FROM whatsapp_campaign_recipients r
      JOIN contacts p ON p.id = r.contact_id
     WHERE ${resultsWhere(scope, tab, undefined)}`);
  return res.rows.map((r) => r.id);
}

export interface ClickedTemplate {
  metaTemplateId: string;
  /** The campaign's messages that used it. */
  messageIds: string[];
  from: Date;
  to: Date;
  /** Another campaign used it then: Meta counts by template, not by campaign. */
  isShared: boolean;
}

/** The templates and days to read clicks for. */
export async function clickedTemplates(
  db: DbType,
  id: string,
): Promise<ClickedTemplate[]> {
  const res = await db.execute<{
    meta_id: string;
    message_ids: string[];
    from: Date | string;
    to: Date | string;
    is_shared: boolean;
  }>(sql`
    WITH mine AS (
      SELECT template_id, min(sent_at) AS from_at, max(sent_at) AS to_at,
             jsonb_agg(DISTINCT message_id) AS message_ids
        FROM whatsapp_campaign_recipients
       WHERE campaign_id = ${id}::uuid AND sent_at IS NOT NULL AND template_id IS NOT NULL
       GROUP BY template_id
    )
    SELECT t.meta_template_id AS meta_id, m.message_ids,
           m.from_at AS from, m.to_at + interval '7 days' AS to,
           EXISTS (
             SELECT 1 FROM whatsapp_campaign_recipients o
              WHERE o.template_id = m.template_id AND o.campaign_id <> ${id}::uuid
                AND o.sent_at BETWEEN m.from_at - interval '7 days' AND m.to_at + interval '7 days'
           ) AS is_shared
      FROM mine m JOIN whatsapp_message_templates t ON t.id = m.template_id
     WHERE t.meta_template_id IS NOT NULL`);
  return res.rows.map((r) => ({
    metaTemplateId: r.meta_id,
    messageIds: r.message_ids,
    from: new Date(r.from),
    to: new Date(r.to),
    isShared: r.is_shared,
  }));
}
