// What a receipt or a reply changes. Meta's webhooks come late, twice and out
// of order, so a state only ever moves forward, in one statement.

import { sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import type { RecipientState } from '../drizzle/schema/whatsapp-campaigns.schema';
import type { Tx } from './audience.queries';
import { openCampaign } from './run.queries';

type Db = DbType | Tx;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const digitsOrNull = (v: string): string | null => (/^\d+$/.test(v) ? v : null);

export interface MatchedPerson {
  id: string;
  campaignId: string;
  messageId: string;
  phone: string;
  state: RecipientState;
  attempts: number;
  /** A campaign that is over can't send again by itself. */
  isOpen: boolean;
}

/**
 * The person a receipt is about: by Meta's id, by our tag, or, when neither
 * is known, the one on this number we got no answer about. `later`: their send
 * is still under way, so ask again in a moment.
 */
export async function matchReceipt(
  db: DbType,
  i: {
    workspaceId: string;
    channelId: number;
    messageId: string;
    tag: string | undefined;
    recipient: string;
  },
): Promise<MatchedPerson | 'later' | null> {
  const digits = digitsOrNull(i.recipient);
  const tag = i.tag && UUID.test(i.tag) ? i.tag : null;
  const res = await db.execute<{
    id: string;
    campaign_id: string;
    message_id: string;
    phone: string;
    state: RecipientState;
    attempts: number;
    is_open: boolean;
    is_known: boolean;
  }>(sql`
    SELECT r.id, r.campaign_id, r.message_id, r.phone_e164 AS phone, r.state, r.attempts,
           c.status IN ('active', 'paused') AS is_open,
           (r.meta_message_id IS NOT NULL OR r.id = ${tag}::uuid) AS is_known
      FROM whatsapp_campaign_recipients r
      JOIN campaigns c ON c.id = r.campaign_id
      JOIN whatsapp_campaigns w ON w.campaign_id = r.campaign_id
     WHERE r.workspace_id = ${i.workspaceId}::uuid
       AND (r.meta_message_id = ${i.messageId}
         OR (r.id = ${tag}::uuid AND r.meta_message_id IS NULL)
         OR (${tag}::uuid IS NULL AND w.channel_id = ${i.channelId}::int
             AND r.meta_message_id IS NULL AND r.state IN ('claimed', 'checking')
             AND r.claimed_at > now() - interval '24 hours'
             AND (r.phone_e164 = '+' || ${digits}::text OR r.wa_id = ${digits}::text)
             AND NOT EXISTS (SELECT 1 FROM inbox_items x
                              WHERE x.channel_id = ${i.channelId}::int
                                AND x.platform_item_id = ${i.messageId})))
     ORDER BY (r.meta_message_id IS NOT NULL) DESC, r.claimed_at DESC
     LIMIT 1
  `);
  const row = res.rows[0];
  if (!row) return null;
  if (!row.is_known && row.state === 'claimed') return 'later';
  return {
    id: row.id,
    campaignId: row.campaign_id,
    messageId: row.message_id,
    phone: row.phone,
    state: row.state,
    attempts: Number(row.attempts),
    isOpen: row.is_open,
  };
}

/** `sent`, `delivered` or `read`. Also proves a message we gave up on went. */
export async function saveReceipt(
  db: DbType,
  i: {
    id: string;
    messageId: string;
    recipient: string;
    state: 'sent' | 'delivered' | 'read';
    at: Date;
  },
): Promise<void> {
  const at = sql`${i.at.toISOString()}::timestamptz`;
  const isDelivered = i.state !== 'sent';
  await db.execute(sql`
    UPDATE whatsapp_campaign_recipients r
       SET meta_message_id = COALESCE(r.meta_message_id, ${i.messageId}),
           wa_id = COALESCE(r.wa_id, ${digitsOrNull(i.recipient)}::text),
           state = CASE WHEN r.state = 'failed' OR
                             array_position(ARRAY['waiting', 'claimed', 'checking', 'held', 'sent', 'delivered', 'read'], r.state)
                           < array_position(ARRAY['waiting', 'claimed', 'checking', 'held', 'sent', 'delivered', 'read'], ${i.state}::text)
                        THEN ${i.state} ELSE r.state END,
           reason = NULL, error_code = NULL, failed_at = NULL, next_try_at = NULL,
           sent_at = COALESCE(r.sent_at, ${at}),
           delivered_at = CASE WHEN ${isDelivered} THEN COALESCE(r.delivered_at, ${at}) ELSE r.delivered_at END,
           read_at = CASE WHEN ${i.state === 'read'} THEN COALESCE(r.read_at, ${at}) ELSE r.read_at END
     WHERE r.id = ${i.id}::uuid AND r.state <> 'skipped'
       AND (r.meta_message_id IS NULL OR r.meta_message_id = ${i.messageId})
       AND (r.state <> 'failed' OR r.reason = 'no_answer')
       -- A late "sent" of a message that failed: it is being sent again.
       AND (r.state <> 'waiting' OR r.error_code IS NULL OR ${isDelivered})`);
}

/** Meta took the message and then couldn't deliver it. */
export async function saveFailure(
  db: DbType,
  i: {
    id: string;
    campaignId: string;
    messageId: string;
    /** `waiting`: it is sent again; its first message stays in the chat. */
    state: 'waiting' | 'failed';
    reason: string | null;
    code: number | null;
    nextTryAt: Date | null;
    isUncounted: boolean;
    at: Date;
  },
): Promise<boolean> {
  const isWaiting = sql`(${i.state === 'waiting'}::boolean AND c.is_open)`;
  const res = await db.execute(sql`
    WITH c AS (${openCampaign(i.campaignId)})
    UPDATE whatsapp_campaign_recipients r
       SET state = CASE WHEN ${isWaiting} THEN 'waiting' ELSE 'failed' END,
           reason = CASE WHEN ${isWaiting} THEN NULL ELSE ${i.reason ?? 'temporary'} END,
           error_code = ${i.code}::int,
           next_try_at = CASE WHEN ${isWaiting} THEN ${i.nextTryAt?.toISOString() ?? null}::timestamptz END,
           attempts = r.attempts - ${i.isUncounted ? 1 : 0}::int,
           failed_at = CASE WHEN ${isWaiting} THEN NULL ELSE ${i.at.toISOString()}::timestamptz END,
           meta_message_id = CASE WHEN ${isWaiting} THEN NULL ELSE COALESCE(r.meta_message_id, ${i.messageId}) END,
           sent_at = CASE WHEN ${isWaiting} THEN NULL ELSE r.sent_at END,
           thread_key = CASE WHEN ${isWaiting} THEN NULL ELSE r.thread_key END
      FROM c
     WHERE r.id = ${i.id}::uuid
       AND r.state IN ('claimed', 'checking', 'held', 'sent')
       -- Without an id, a repeat about the try before this one is ignored.
       AND (r.meta_message_id = ${i.messageId}
         OR (r.meta_message_id IS NULL
             AND r.claimed_at <= ${i.at.toISOString()}::timestamptz + interval '5 seconds'))`);
  return (res.rowCount ?? 0) > 0;
}

export interface RepliedPerson {
  id: string;
  campaignId: string;
  phone: string;
  wabaId: string;
}

/** The campaign message a reply answers: the quoted one, else the latest of a week. */
export async function saveReply(
  db: DbType,
  i: {
    workspaceId: string;
    channelId: number;
    from: string;
    answersId: string | null;
    at: Date;
  },
): Promise<RepliedPerson | null> {
  const digits = digitsOrNull(i.from);
  const at = sql`${i.at.toISOString()}::timestamptz`;
  const res = await db.execute<{
    id: string;
    campaign_id: string;
    phone: string;
    waba_id: string;
  }>(sql`
    UPDATE whatsapp_campaign_recipients u
       SET replied_at = COALESCE(u.replied_at, ${at})
      FROM (
        SELECT r.id, w.waba_id
          FROM whatsapp_campaign_recipients r
          JOIN whatsapp_campaigns w ON w.campaign_id = r.campaign_id
         WHERE r.workspace_id = ${i.workspaceId}::uuid
           AND w.channel_id = ${i.channelId}::int
           AND (r.meta_message_id = ${i.answersId}
             OR ((r.phone_e164 = '+' || ${digits}::text OR r.wa_id = ${digits}::text)
                 AND r.sent_at BETWEEN ${at} - interval '7 days' AND ${at} + interval '1 minute'))
         ORDER BY (r.meta_message_id IS NOT DISTINCT FROM ${i.answersId}) DESC, r.sent_at DESC
         LIMIT 1
      ) m
     WHERE u.id = m.id
    RETURNING u.id, u.campaign_id, u.phone_e164 AS phone, m.waba_id`);
  const row = res.rows[0];
  return row
    ? {
        id: row.id,
        campaignId: row.campaign_id,
        phone: row.phone,
        wabaId: row.waba_id,
      }
    : null;
}

/** False when they had said stop before. */
export async function saveStop(
  db: Db,
  i: {
    wabaId: string;
    phone: string;
    how: 'meta' | 'typed' | 'manual';
    messageId: string | null;
    at: Date;
  },
): Promise<boolean> {
  const res = await db.execute(sql`
    INSERT INTO whatsapp_marketing_stops (waba_id, phone_e164, how, stopped_at, message_id)
    VALUES (${i.wabaId}, ${i.phone}, ${i.how}, ${i.at.toISOString()}::timestamptz, ${i.messageId})
    ON CONFLICT (waba_id, phone_e164) DO UPDATE SET how = 'meta'
      WHERE EXCLUDED.how = 'meta' AND whatsapp_marketing_stops.how <> 'meta'
    RETURNING (xmax = 0) AS is_new`);
  return res.rows[0]?.is_new === true;
}

/** Counts the stop against the campaign message it followed. */
export async function markStopped(
  db: Db,
  recipientId: string,
  at: Date,
): Promise<void> {
  await db.execute(sql`
    UPDATE whatsapp_campaign_recipients
       SET stopped_at = COALESCE(stopped_at, ${at.toISOString()}::timestamptz)
     WHERE id = ${recipientId}::uuid`);
}

/** A person turned offers off or on inside WhatsApp, for the whole account. */
export async function savePreference(
  db: DbType,
  i: { wabaId: string; waId: string; wants: 'stop' | 'resume'; at: Date },
): Promise<string[]> {
  const at = sql`${i.at.toISOString()}::timestamptz`;
  // Meta's id can differ from the phone we sent to.
  const known = await db.execute<{
    phone: string;
    id: string;
    campaign_id: string;
  }>(sql`
    SELECT DISTINCT ON (r.phone_e164) r.phone_e164 AS phone, r.id, r.campaign_id
      FROM whatsapp_campaigns w
      JOIN whatsapp_campaign_recipients r ON r.campaign_id = w.campaign_id
     WHERE w.waba_id = ${i.wabaId} AND r.sent_at IS NOT NULL
       AND (r.wa_id = ${i.waId} OR r.phone_e164 = '+' || ${i.waId}::text)
     ORDER BY r.phone_e164, r.sent_at DESC`);
  const phones = [
    ...new Set([`+${i.waId}`, ...known.rows.map((r) => r.phone)]),
  ];
  if (i.wants === 'resume') {
    await db.execute(sql`
      DELETE FROM whatsapp_marketing_stops
       WHERE waba_id = ${i.wabaId} AND how <> 'manual' AND stopped_at <= ${at}
         AND phone_e164 IN (SELECT jsonb_array_elements_text(${JSON.stringify(phones)}::jsonb))`);
    await db.execute(sql`
      UPDATE whatsapp_campaign_recipients r SET stopped_at = NULL
       WHERE r.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(known.rows.map((k) => k.id))}::jsonb)::uuid)
         AND r.stopped_at <= ${at}
         AND NOT EXISTS (SELECT 1 FROM whatsapp_marketing_stops s
                          WHERE s.waba_id = ${i.wabaId} AND s.phone_e164 = r.phone_e164)`);
    return [];
  }
  for (const phone of phones) {
    await saveStop(db, { ...i, phone, how: 'meta', messageId: null });
  }
  await db.execute(sql`
    UPDATE whatsapp_campaign_recipients SET stopped_at = COALESCE(stopped_at, ${at})
     WHERE id IN (SELECT jsonb_array_elements_text(${JSON.stringify(known.rows.map((r) => r.id))}::jsonb)::uuid)
       AND sent_at > ${at} - interval '7 days'`);
  return known.rows.map((r) => r.campaign_id);
}

export async function askAboutStop(
  db: DbType,
  i: {
    workspaceId: string;
    channelId: number;
    campaignId: string;
    phone: string;
    wabaId: string;
    messageId: string;
    at: Date;
  },
): Promise<void> {
  await db.execute(sql`
    INSERT INTO whatsapp_stop_questions
      (workspace_id, channel_id, campaign_id, phone_e164, message_id, asked_at)
    SELECT ${i.workspaceId}::uuid, ${i.channelId}::int, ${i.campaignId}::uuid,
           ${i.phone}, ${i.messageId}, ${i.at.toISOString()}::timestamptz
     WHERE NOT EXISTS (SELECT 1 FROM whatsapp_marketing_stops s
                        WHERE s.waba_id = ${i.wabaId} AND s.phone_e164 = ${i.phone})
    ON CONFLICT DO NOTHING`);
}

const EARLY_PEOPLE = 100;
const EARLY_STOPS = 4;

/**
 * Many of the first people asked to stop, and nobody has looked at it yet.
 * Each message, and each time of a repeat, is looked at anew.
 */
export async function isStoppingEarly(
  db: DbType,
  campaignId: string,
): Promise<boolean> {
  const res = await db.execute<{ stops: number }>(sql`
    WITH last AS (
      SELECT r.run_id, r.message_id, min(r.sent_at) AS since
        FROM whatsapp_campaign_recipients r
       WHERE r.campaign_id = ${campaignId}::uuid AND r.sent_at IS NOT NULL
       GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 1
    )
    SELECT count(*) FILTER (WHERE f.stopped_at IS NOT NULL)::int AS stops
      FROM (SELECT r.stopped_at FROM whatsapp_campaign_recipients r
              JOIN last ON last.run_id = r.run_id AND last.message_id = r.message_id
             WHERE r.sent_at IS NOT NULL
             ORDER BY r.sent_at, r.id LIMIT ${EARLY_PEOPLE}::int) f
     WHERE EXISTS (SELECT 1 FROM whatsapp_campaign_recipients r
                    WHERE r.campaign_id = ${campaignId}::uuid AND r.state = 'waiting')
       AND NOT EXISTS (SELECT 1 FROM whatsapp_campaign_events e
                        WHERE e.campaign_id = ${campaignId}::uuid
                          AND e.type = 'paused' AND e.data->>'reason' = 'early_stop'
                          AND e.created_at >= (SELECT since FROM last))`);
  return Number(res.rows[0]?.stops ?? 0) >= EARLY_STOPS;
}
