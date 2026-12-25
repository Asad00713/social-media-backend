// The sender's statements. A person is claimed in the same transaction that
// counts them against the daily limit, before Meta is called: a crash can
// leave someone unanswered, never sent to twice by us.

import { sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import type { RecipientState } from '../drizzle/schema/whatsapp-campaigns.schema';
import { countUsed, sharedAccounts, turnOf } from './audience.queries';
import { HAS_ANSWERED } from './follow-up.queries';
import { isAsWritten, openCampaign, perDayOf } from './run.queries';

export const BATCH = 10;

/** One message of one campaign: what a batch is made of. */
export interface NextMessage {
  id: string;
  workspaceId: string;
  messageId: string;
}

/** The number's next message with someone due, leaving out `held` ones. */
export async function nextMessage(
  db: DbType,
  channelId: number,
  held: string[],
): Promise<NextMessage | null> {
  const res = await db.execute<{
    id: string;
    workspace_id: string;
    message_id: string;
  }>(sql`
    SELECT c.id, c.workspace_id, m.id AS message_id
      FROM whatsapp_campaigns w
      JOIN campaigns c ON c.id = w.campaign_id AND c.status = 'active'
      JOIN workspace ws ON ws.id = c.workspace_id AND ws.deleted_at IS NULL
      JOIN whatsapp_campaign_messages m ON m.campaign_id = c.id
     WHERE w.channel_id = ${channelId}::int AND w.locked_at IS NOT NULL
       AND NOT (m.id::text IN (SELECT jsonb_array_elements_text(${JSON.stringify(held)}::jsonb)))
       AND EXISTS (SELECT 1 FROM whatsapp_campaign_recipients r
                    WHERE r.campaign_id = c.id AND r.message_id = m.id
                      AND r.state = 'waiting'
                      AND (r.next_try_at IS NULL OR r.next_try_at <= now()))
     ORDER BY w.go_first_at DESC NULLS LAST, ${turnOf('w', 'm')}, w.locked_at,
              c.id, m.position
     LIMIT 1
  `);
  const row = res.rows[0];
  return row
    ? {
        id: row.id,
        workspaceId: row.workspace_id,
        messageId: row.message_id,
      }
    : null;
}

/** Numbers with a campaign that has someone due. */
export async function numbersWithWork(db: DbType): Promise<number[]> {
  const res = await db.execute<{ channel_id: number }>(sql`
    SELECT DISTINCT w.channel_id
      FROM whatsapp_campaigns w
      JOIN campaigns c ON c.id = w.campaign_id AND c.status = 'active'
      JOIN workspace ws ON ws.id = c.workspace_id AND ws.deleted_at IS NULL
     WHERE w.channel_id IS NOT NULL AND w.locked_at IS NOT NULL
       AND EXISTS (SELECT 1 FROM whatsapp_campaign_recipients r
                    WHERE r.campaign_id = c.id AND r.state = 'waiting'
                      AND (r.next_try_at IS NULL OR r.next_try_at <= now()))
  `);
  return res.rows.map((r) => Number(r.channel_id));
}

export interface ClaimedPerson {
  id: string;
  phone: string;
  name: string | null;
  email: string | null;
  /** This try included. */
  attempts: number;
  ledgerId: number;
}

export type Claim =
  | { is: 'claimed'; people: ClaimedPerson[] }
  /** The business has reached its limit for now. */
  | { is: 'full' }
  /** What is left of it belongs to a message that goes first. */
  | { is: 'behind' }
  /** The message says something else now: read it again. */
  | { is: 'changed' }
  | { is: 'stopped' };

export async function claimPeople(
  db: DbType,
  i: {
    campaignId: string;
    messageId: string;
    /** When the words about to be sent were written. */
    writtenAt: Date;
    /** Whoever has answered since doesn't get it. */
    isFollowUp: boolean;
    channelId: number;
    wabaId: string;
    templateId: string;
    isMarketing: boolean;
    skipRecentDays: number | null;
  },
  now: Date,
): Promise<Claim> {
  return db.transaction(async (tx) => {
    // One claim at a time for everyone who shares the limit.
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(hashtextextended('wa-limit|' || COALESCE(
        (SELECT limit_key FROM whatsapp_accounts WHERE waba_id = ${i.wabaId}),
        ${i.wabaId}::text), 0))`);
    // Held until the claim is written, so "Stop" waits for it.
    const going = await tx.execute(sql`
      SELECT 1 FROM campaigns
       WHERE id = ${i.campaignId}::uuid AND status = 'active' FOR SHARE`);
    if (going.rows.length === 0) return { is: 'stopped' };
    // A new time of a repeat, or a change, came in between.
    const same = await tx.execute(sql`
      SELECT 1 FROM whatsapp_campaign_messages m WHERE ${isAsWritten(i)}`);
    if (same.rows.length === 0) return { is: 'changed' };

    const perDay = await perDayOf(tx, i.wabaId);
    let room = BATCH;
    if (perDay !== null) {
      const left = perDay - (await countUsed(tx, i.wabaId, now));
      if (left <= 0) return { is: 'full' };
      const ahead = await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n
          FROM whatsapp_campaigns me
          JOIN whatsapp_campaign_messages mine ON mine.id = ${i.messageId}::uuid
          JOIN whatsapp_campaigns w ON w.waba_id IN (${sharedAccounts(i.wabaId)})
           AND w.locked_at IS NOT NULL
          JOIN whatsapp_campaign_messages m ON m.campaign_id = w.campaign_id AND m.id <> mine.id
           AND (COALESCE(w.go_first_at, '-infinity') > COALESCE(me.go_first_at, '-infinity')
                OR (w.go_first_at IS NOT DISTINCT FROM me.go_first_at
                    AND (${turnOf('w', 'm')}, w.locked_at, w.campaign_id, m.position)
                        < (${turnOf('me', 'mine')}, me.locked_at, me.campaign_id, mine.position)))
          JOIN campaigns c ON c.id = w.campaign_id AND c.status = 'active'
          JOIN whatsapp_campaign_recipients r ON r.campaign_id = w.campaign_id
           AND r.message_id = m.id AND r.state = 'waiting'
           AND (r.next_try_at IS NULL OR r.next_try_at <= now())
          -- One that can't send now must not hold the others up.
          JOIN workspace ws ON ws.id = c.workspace_id AND ws.deleted_at IS NULL
          JOIN whatsapp_message_templates t ON t.id = m.template_id AND t.status = 'APPROVED'
         WHERE me.campaign_id = ${i.campaignId}::uuid AND w.channel_id IS NOT NULL`);
      room = Math.min(BATCH, left - Number(ahead.rows[0]?.n ?? 0));
      if (room <= 0) return { is: 'behind' };
    }

    const at = now.toISOString();
    const res = await tx.execute<{
      id: string;
      phone: string;
      name: string | null;
      email: string | null;
      attempts: number;
      ledger_id: number | string;
    }>(sql`
      WITH picked AS (
        SELECT r.id FROM whatsapp_campaign_recipients r
         WHERE r.campaign_id = ${i.campaignId}::uuid
           AND r.message_id = ${i.messageId}::uuid AND r.state = 'waiting'
           AND (r.next_try_at IS NULL OR r.next_try_at <= now())
         ORDER BY r.send_order, r.id
         LIMIT ${room}::int
           FOR UPDATE SKIP LOCKED
      ), checked AS (
        SELECT r.id, r.phone_e164, COALESCE(p.name, r.name) AS name, p.email,
               CASE
                 WHEN p.id IS NULL THEN 'removed'
                 -- The old number may be someone else's.
                 WHEN p.phone_e164 IS DISTINCT FROM r.phone_e164 THEN 'number_changed'
                 -- Held up until the next time of a repeat: that one is theirs.
                 WHEN EXISTS (
                   SELECT 1 FROM whatsapp_campaign_runs x
                     JOIN whatsapp_campaign_runs y
                       ON y.campaign_id = x.campaign_id AND y.started_at > x.started_at
                    WHERE x.id = r.run_id) THEN 'next_time'
                 -- Someone is talking to them now.
                 WHEN ${i.isFollowUp} AND ${HAS_ANSWERED} THEN 'replied'
                 WHEN ${i.isMarketing || i.isFollowUp} AND EXISTS (
                   SELECT 1 FROM whatsapp_marketing_stops s
                    WHERE s.waba_id = ${i.wabaId} AND s.phone_e164 = r.phone_e164)
                   THEN 'stopped'
                 WHEN NOT EXISTS (
                   SELECT 1 FROM whatsapp_contact_consents k
                    WHERE k.channel_id = ${i.channelId}::int
                      AND k.contact_key = substr(r.phone_e164, 2)) THEN 'no_opt_in'
                 -- Two campaigns under way at once: the list was made before.
                 WHEN EXISTS (
                   SELECT 1 FROM whatsapp_campaign_recipients o
                    WHERE o.workspace_id = r.workspace_id AND o.phone_e164 = r.phone_e164
                      AND o.campaign_id <> r.campaign_id
                      AND o.state NOT IN ('waiting', 'failed', 'skipped')
                      AND COALESCE(o.sent_at, o.claimed_at)
                          > ${at}::timestamptz - make_interval(days => ${i.skipRecentDays}::int))
                   THEN 'recent'
               END AS why
          FROM picked JOIN whatsapp_campaign_recipients r ON r.id = picked.id
          LEFT JOIN contacts p ON p.id = r.contact_id
      ), ledger AS (
        INSERT INTO whatsapp_send_ledger (limit_key, phone_e164, sent_at)
        SELECT ${i.wabaId}, phone_e164, ${at}::timestamptz FROM checked WHERE why IS NULL
        RETURNING id, phone_e164
      )
      UPDATE whatsapp_campaign_recipients r
         SET state = CASE WHEN k.why IS NULL THEN 'claimed' ELSE 'skipped' END,
             reason = k.why,
             attempts = r.attempts + (k.why IS NULL)::int,
             claimed_at = CASE WHEN k.why IS NULL THEN ${at}::timestamptz END,
             next_try_at = NULL, error_code = NULL,
             template_id = CASE WHEN k.why IS NULL THEN ${i.templateId}::uuid END
        FROM checked k
        -- One person can be here twice, from this time of a repeat and the last.
        LEFT JOIN ledger l ON k.why IS NULL AND l.phone_e164 = k.phone_e164
       WHERE r.id = k.id
      RETURNING r.id, r.phone_e164 AS phone, k.name, k.email, r.attempts,
                l.id AS ledger_id
    `);
    return {
      is: 'claimed',
      people: res.rows
        .filter((r) => r.ledger_id !== null)
        .map((r) => ({
          id: r.id,
          phone: r.phone,
          name: r.name,
          email: r.email,
          attempts: Number(r.attempts),
          ledgerId: Number(r.ledger_id),
        })),
    };
  });
}

export interface AcceptedSend {
  id: string;
  messageId: string;
  waId: string | null;
  isHeld: boolean;
  at: Date;
}

/** Meta took these. A receipt that came first has already said more. */
export async function saveAccepted(
  db: DbType,
  sent: AcceptedSend[],
): Promise<Map<string, Date>> {
  if (sent.length === 0) return new Map();
  const rows = sent.map((s) => ({
    id: s.id,
    m: s.messageId,
    w: s.waId,
    s: s.isHeld ? 'held' : 'sent',
    t: s.at.toISOString(),
  }));
  const res = await db.execute<{ id: string; sent_at: Date | string | null }>(
    sql`
    UPDATE whatsapp_campaign_recipients r
       SET meta_message_id = g.m, wa_id = COALESCE(g.w, r.wa_id),
           state = CASE WHEN r.state IN ('claimed', 'checking') THEN g.s ELSE r.state END,
           sent_at = COALESCE(r.sent_at, CASE WHEN g.s = 'sent' THEN g.t END)
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
           AS g(id uuid, m text, w text, s text, t timestamptz)
     WHERE r.id = g.id AND r.state NOT IN ('waiting', 'failed', 'skipped')
    RETURNING r.id, r.sent_at`,
  );
  return new Map(
    res.rows.flatMap((r) =>
      r.sent_at ? [[r.id, new Date(r.sent_at)] as const] : [],
    ),
  );
}

export interface RefusedSend {
  id: string;
  state: Extract<RecipientState, 'waiting' | 'checking' | 'failed'>;
  reason: string | null;
  code: number | null;
  nextTryAt: Date | null;
  /** Not this person's fault: the try doesn't count. */
  isUncounted: boolean;
  /** Set when it surely didn't go: the place in the daily limit is free again. */
  ledgerId: number | null;
}

export async function saveRefused(
  db: DbType,
  campaignId: string,
  refused: RefusedSend[],
  now: Date,
): Promise<void> {
  if (refused.length === 0) return;
  const rows = refused.map((r) => ({
    id: r.id,
    s: r.state,
    r: r.reason,
    c: r.code,
    n: r.nextTryAt?.toISOString() ?? null,
    u: r.isUncounted,
    l: r.ledgerId,
  }));
  const given = sql`jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
    AS g(id uuid, s text, r text, c int, n timestamptz, u boolean, l bigint)`;
  // Stopped meanwhile: nobody goes back in line.
  const isOver = sql`(g.s = 'waiting' AND NOT c.is_open)`;
  await db.execute(sql`
    WITH c AS (${openCampaign(campaignId)})
    UPDATE whatsapp_campaign_recipients r
       SET state = CASE WHEN ${isOver} THEN 'skipped' ELSE g.s END,
           reason = CASE WHEN ${isOver} THEN 'campaign_stopped' ELSE g.r END,
           error_code = g.c,
           next_try_at = CASE WHEN ${isOver} THEN NULL ELSE g.n END,
           attempts = r.attempts - g.u::int,
           failed_at = CASE WHEN g.s = 'failed' THEN ${now.toISOString()}::timestamptz END
      FROM c, ${given}
     WHERE r.id = g.id AND r.state = 'claimed'`);
  await db.execute(sql`
    DELETE FROM whatsapp_send_ledger USING ${given}
     WHERE whatsapp_send_ledger.id = g.l`);
}

/**
 * People Meta never answered about. Silence means something only when
 * receipts for others arrive: then the message didn't go and it is sent again.
 */
export async function settleSilent(db: DbType, now: Date): Promise<void> {
  const at = sql`${now.toISOString()}::timestamptz`;
  await db.execute(sql`
    UPDATE whatsapp_campaign_recipients SET state = 'checking'
     WHERE state = 'claimed' AND claimed_at < ${at} - interval '2 minutes'`);
  await db.execute(sql`
    UPDATE whatsapp_campaign_recipients r
       SET state = CASE WHEN r.attempts < 3 AND c.status IN ('active', 'paused')
                        THEN 'waiting' ELSE 'failed' END,
           reason = CASE WHEN r.attempts < 3 AND c.status IN ('active', 'paused')
                         THEN NULL ELSE 'no_answer' END,
           failed_at = CASE WHEN r.attempts < 3 AND c.status IN ('active', 'paused')
                            THEN NULL ELSE ${at} END
      FROM whatsapp_campaigns w
      JOIN campaigns c ON c.id = w.campaign_id
      JOIN whatsapp_accounts a ON a.waba_id = w.waba_id
     WHERE w.campaign_id = r.campaign_id AND r.state = 'checking'
       AND r.claimed_at < ${at} - interval '15 minutes'
       AND a.last_receipt_at > r.claimed_at + interval '1 minute'`);
  await db.execute(sql`
    UPDATE whatsapp_campaign_recipients
       SET state = 'failed', reason = 'no_answer', failed_at = ${at}
     WHERE state IN ('checking', 'held')
       AND claimed_at < ${at} - interval '24 hours'`);
}
