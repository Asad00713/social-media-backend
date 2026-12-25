// What a campaign's report reads. Counts are of people: a campaign sends each
// one message.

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

export async function loadCounts(
  db: DbType,
  campaignIds: string[],
): Promise<Map<string, PeopleCounts & { repliesWaiting: number }>> {
  const res = await db.execute<
    Record<keyof PeopleCounts | 'repliesWaiting', number> & { id: string }
  >(sql`
    SELECT r.campaign_id AS id, count(*)::int AS total,
           (count(*) FILTER (WHERE r.state IN ('waiting', 'claimed', 'checking', 'held')))::int AS waiting,
           (count(*) FILTER (WHERE r.state = 'held'))::int AS held,
           (count(*) FILTER (WHERE ${IS_REACHED}))::int AS reached,
           (count(*) FILTER (WHERE ${IS_DELIVERED}))::int AS delivered,
           (count(*) FILTER (WHERE ${IS_READ}))::int AS read,
           (count(*) FILTER (WHERE r.replied_at IS NOT NULL))::int AS replied,
           (count(*) FILTER (WHERE r.state = 'failed'))::int AS failed,
           (count(*) FILTER (WHERE r.state = 'skipped'))::int AS skipped,
           (count(*) FILTER (WHERE r.stopped_at IS NOT NULL))::int AS "stoppedOffers",
           (count(*) FILTER (WHERE ${isReplyWaiting}))::int AS "repliesWaiting"
      FROM whatsapp_campaign_recipients r
     WHERE r.campaign_id IN
           (SELECT jsonb_array_elements_text(${JSON.stringify(campaignIds)}::jsonb)::uuid)
     GROUP BY r.campaign_id`);
  return new Map(
    res.rows.map(({ id, ...n }) => [
      id,
      Object.fromEntries(
        Object.entries(n).map(([k, v]) => [k, Number(v)]),
      ) as unknown as PeopleCounts & { repliesWaiting: number },
    ]),
  );
}

/** When the first of the waiting replies can no longer be answered freely. */
export async function firstReplyCloses(
  db: DbType,
  id: string,
): Promise<string | null> {
  const res = await db.execute<{ at: Date | string | null }>(sql`
    SELECT min(ic.reply_window_closes_at) AS at
      FROM whatsapp_campaign_recipients r
      JOIN inbox_conversations ic
        ON ic.workspace_id = r.workspace_id AND ic.thread_key = r.thread_key
     WHERE r.campaign_id = ${id}::uuid AND ${isReplyWaiting}`);
  const at = res.rows[0]?.at;
  return at ? new Date(at).toISOString() : null;
}

export interface ReportDay {
  date: string;
  /** Went that day. */
  sent: number;
  /** Still to go, on the day they are expected. */
  waiting: number;
}

export async function loadDays(
  db: DbType,
  id: string,
  timeZone: string,
): Promise<ReportDay[]> {
  const res = await db.execute<{
    day: string;
    sent: number;
    waiting: number;
  }>(sql`
    SELECT day::text AS day, sum(sent)::int AS sent, sum(waiting)::int AS waiting
      FROM (
        SELECT (sent_at AT TIME ZONE ${timeZone})::date AS day, 1 AS sent, 0 AS waiting
          FROM whatsapp_campaign_recipients
         WHERE campaign_id = ${id}::uuid AND sent_at IS NOT NULL
        UNION ALL
        SELECT planned_on, 0, 1 FROM whatsapp_campaign_recipients
         WHERE campaign_id = ${id}::uuid AND state = 'waiting' AND planned_on IS NOT NULL
      ) d
     GROUP BY day ORDER BY day`);
  return res.rows.map((r) => ({
    date: r.day,
    sent: Number(r.sent),
    waiting: Number(r.waiting),
  }));
}

/** 24 numbers: how many read it in each hour of the day. */
export async function loadReadHours(
  db: DbType,
  id: string,
  timeZone: string,
): Promise<number[]> {
  const res = await db.execute<{ hour: number; n: number }>(sql`
    SELECT extract(hour FROM read_at AT TIME ZONE ${timeZone})::int AS hour,
           count(*)::int AS n
      FROM whatsapp_campaign_recipients
     WHERE campaign_id = ${id}::uuid AND read_at IS NOT NULL
     GROUP BY 1`);
  const hours = Array.from({ length: 24 }, () => 0);
  for (const r of res.rows) hours[Number(r.hour)] = Number(r.n);
  return hours;
}

export async function loadFailed(
  db: DbType,
  id: string,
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
      FROM whatsapp_campaign_recipients
     WHERE campaign_id = ${id}::uuid AND state = 'failed'
     GROUP BY 1`);
  return res.rows.map((r) => ({
    reason: r.reason,
    people: Number(r.people),
    lastFailedAt: new Date(r.last),
    resting: Number(r.resting),
  }));
}

/** Who Meta bills for, by the kind of message they got. */
export async function loadBilled(
  db: DbType,
  id: string,
): Promise<{ phone: string; category: 'MARKETING' | 'UTILITY' }[]> {
  const res = await db.execute<{ phone: string; is_utility: boolean }>(sql`
    SELECT r.phone_e164 AS phone, coalesce(t.category = 'UTILITY', false) AS is_utility
      FROM whatsapp_campaign_recipients r
      LEFT JOIN whatsapp_message_templates t ON t.id = r.template_id
     WHERE r.campaign_id = ${id}::uuid AND ${IS_DELIVERED}`);
  return res.rows.map((r) => ({
    phone: r.phone,
    category: r.is_utility ? 'UTILITY' : 'MARKETING',
  }));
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

function resultsWhere(id: string, tab: ResultTab, q: string | undefined): SQL {
  const term = (q ?? '').trim();
  if (term === '') return sql`r.campaign_id = ${id}::uuid AND ${TABS[tab]}`;
  const digits = /[a-z]/i.test(term)
    ? ''
    : term.replace(/\D/g, '').replace(/^0+/, '');
  return sql`r.campaign_id = ${id}::uuid AND ${TABS[tab]}
    AND (coalesce(p.name, r.name) ILIKE ${`%${escapeLike(term)}%`}
      ${digits ? sql`OR r.phone_e164 LIKE ${`%${digits}%`}` : sql``})`;
}

export interface ResultPerson {
  id: string;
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
  id: string,
  i: { tab: ResultTab; q?: string; offset: number; limit: number; asOf: Date },
): Promise<{ items: ResultPerson[]; total: number }> {
  const where = resultsWhere(id, i.tab, i.q);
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
      SELECT r.id, r.contact_id, coalesce(p.name, r.name) AS name,
             r.phone_e164 AS phone, r.state, r.reason, r.sent_at,
             CASE WHEN r.state = 'waiting' THEN r.planned_on::text END AS planned_on,
             r.delivered_at, r.read_at, r.replied_at, r.failed_at, r.stopped_at,
             ic.id AS conversation_id, a.text AS reply
        FROM whatsapp_campaign_recipients r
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
                     THEN r.replied_at END DESC NULLS LAST, r.send_order, r.id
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
  id: string,
  tab: ResultTab,
): Promise<string[]> {
  const res = await db.execute<{ id: string }>(sql`
    SELECT DISTINCT p.id FROM whatsapp_campaign_recipients r
      JOIN contacts p ON p.id = r.contact_id
     WHERE ${resultsWhere(id, tab, undefined)}`);
  return res.rows.map((r) => r.id);
}

/**
 * The templates and days to read clicks for, or null when another campaign
 * used one of them then: Meta counts by template, not by campaign.
 */
export async function clicksRange(
  db: DbType,
  id: string,
): Promise<{ metaTemplateIds: string[]; from: Date; to: Date } | null> {
  const res = await db.execute<{
    ids: string[] | null;
    from: Date | string | null;
    to: Date | string | null;
    is_shared: boolean;
  }>(sql`
    WITH mine AS (
      SELECT template_id, min(sent_at) AS from_at, max(sent_at) AS to_at
        FROM whatsapp_campaign_recipients
       WHERE campaign_id = ${id}::uuid AND sent_at IS NOT NULL AND template_id IS NOT NULL
       GROUP BY template_id
    )
    SELECT to_jsonb(array_agg(DISTINCT t.meta_template_id)
             FILTER (WHERE t.meta_template_id IS NOT NULL)) AS ids,
           min(m.from_at) AS from, max(m.to_at) + interval '7 days' AS to,
           coalesce(bool_or(EXISTS (
             SELECT 1 FROM whatsapp_campaign_recipients o
              WHERE o.template_id = m.template_id AND o.campaign_id <> ${id}::uuid
                AND o.sent_at BETWEEN m.from_at - interval '7 days' AND m.to_at + interval '7 days'
           )), false) AS is_shared
      FROM mine m JOIN whatsapp_message_templates t ON t.id = m.template_id`);
  const row = res.rows[0];
  if (!row?.ids?.length || !row.from || !row.to || row.is_shared) return null;
  return {
    metaTemplateIds: row.ids,
    from: new Date(row.from),
    to: new Date(row.to),
  };
}
