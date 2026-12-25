// The facts beside a report's numbers: who shares its days, and what led to a pause.

import { sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import { loadLimitUse, sharedAccounts } from './audience.queries';
import type { ReportDay } from './report.queries';
import { perDayOf } from './run.queries';

const DAY_MS = 86_400_000;

export interface SharedDays {
  /** The report's days, each with the people other campaigns reach on it. */
  days: (ReportDay & { others: number })[];
  /** This workspace's campaigns among them, and their people on these days. */
  sharing: { campaignId: string; name: string; people: number }[];
}

/**
 * Other campaigns on the same daily limit: whom they reached, and whom they
 * plan. Other workspaces can share the limit; only totals of theirs leave here.
 */
export async function shareDays(
  db: DbType,
  i: {
    workspaceId: string;
    wabaId: string;
    campaignId: string;
    timeZone: string;
    days: ReportDay[];
    today: string;
    now: Date;
  },
): Promise<SharedDays> {
  const [first] = i.days;
  const last = i.days[i.days.length - 1];
  if (!first || !last) return { days: [], sharing: [] };

  const others = new Map(i.days.map((d) => [d.date, 0]));
  const sharing = new Map<string, SharedDays['sharing'][number]>();
  const take = (
    day: string,
    people: number,
    mine: { id: string; name: string } | null,
  ) => {
    const before = others.get(day);
    if (before === undefined || people === 0) return;
    others.set(day, before + people);
    if (!mine) return;
    const known = sharing.get(mine.id);
    if (known) known.people += people;
    else sharing.set(mine.id, { campaignId: mine.id, name: mine.name, people });
  };

  const sent = await db.execute<{
    id: string;
    name: string;
    is_mine: boolean;
    day: string;
    people: number;
  }>(sql`
    SELECT c.id, c.name, c.workspace_id = ${i.workspaceId}::uuid AS is_mine,
           (r.sent_at AT TIME ZONE ${i.timeZone})::date::text AS day,
           count(*)::int AS people
      FROM whatsapp_campaigns w
      JOIN campaigns c ON c.id = w.campaign_id
      JOIN whatsapp_campaign_recipients r ON r.campaign_id = c.id
     WHERE w.waba_id IN (${sharedAccounts(i.wabaId)})
       AND c.id <> ${i.campaignId}::uuid
       AND EXISTS (
         SELECT 1 FROM whatsapp_campaign_runs u
          WHERE u.campaign_id = c.id
            AND u.started_at < (${last.date}::date + 1)::timestamp AT TIME ZONE ${i.timeZone}
            AND coalesce(u.finished_at, 'infinity')
                >= ${first.date}::date::timestamp AT TIME ZONE ${i.timeZone})
       AND r.sent_at >= ${first.date}::date::timestamp AT TIME ZONE ${i.timeZone}
       AND r.sent_at < (${last.date}::date + 1)::timestamp AT TIME ZONE ${i.timeZone}
     GROUP BY c.id, day
     ORDER BY day, c.id`);
  for (const r of sent.rows) {
    take(r.day, Number(r.people), r.is_mine ? r : null);
  }

  if (last.date >= i.today) {
    // Campaigns that start on any of these days count, not only running ones.
    const daysLeft = (Date.parse(last.date) - Date.parse(i.today)) / DAY_MS + 1;
    const use = await loadLimitUse(db, {
      workspaceId: i.workspaceId,
      wabaId: i.wabaId,
      campaignId: i.campaignId,
      startAt: new Date(i.now.getTime() + daysLeft * DAY_MS),
      perDay: await perDayOf(db, i.wabaId),
      timeZone: i.timeZone,
      turn: 2,
    });
    const named: Record<string, number> = {};
    for (const s of use.sharing) {
      for (const [day, people] of Object.entries(s.days)) {
        take(day, people, { id: s.campaignId, name: s.name });
        named[day] = (named[day] ?? 0) + people;
      }
    }
    for (const [day, people] of Object.entries(use.others)) {
      take(day, people - (named[day] ?? 0), null);
    }
  }

  return {
    days: i.days.map((d) => ({ ...d, others: others.get(d.date) ?? 0 })),
    sharing: [...sharing.values()],
  };
}

export interface PauseFacts {
  /** Meta's first or second pause of the message; null when it didn't say. */
  nth: 1 | 2 | null;
  until: string | null;
  /** The first person who asked for no more offers. */
  firstStopAt: string | null;
  /** People who got another campaign in the two weeks before, and how long before (the median). */
  earlierMessage: { people: number; days: number } | null;
}

/** What Meta said about the pause, and what may have led to it. */
export async function loadPauseFacts(
  db: DbType,
  id: string,
): Promise<PauseFacts> {
  const [template, stop, earlier] = await Promise.all([
    db.execute<{ pause: string | null; until: Date | string | null }>(sql`
      SELECT coalesce(t.pause_reason, (
               SELECT e.data->>'pauseReason' FROM whatsapp_template_events e
                WHERE e.template_id = t.id AND e.data->>'pauseReason' IS NOT NULL
                ORDER BY e.created_at DESC LIMIT 1)) AS pause,
             t.paused_until AS until
        FROM whatsapp_campaign_messages m
        JOIN whatsapp_campaigns w ON w.campaign_id = m.campaign_id
        JOIN whatsapp_message_templates t ON t.id = m.template_id
       WHERE m.campaign_id = ${id}::uuid
       ORDER BY (m.id = w.pause_message_id) DESC NULLS LAST, m.position LIMIT 1`),
    db.execute<{ at: Date | string | null }>(sql`
      SELECT min(stopped_at) AS at FROM whatsapp_campaign_recipients
       WHERE campaign_id = ${id}::uuid`),
    db.execute<{ people: number; days: number | null }>(sql`
      SELECT count(*)::int AS people,
             (percentile_disc(0.5) WITHIN GROUP (ORDER BY gap))::int AS days
        FROM (
          SELECT greatest(1, round(extract(epoch FROM r.sent_at - max(o.sent_at)) / 86400)) AS gap
            FROM whatsapp_campaign_recipients r
            JOIN whatsapp_campaign_recipients o
              ON o.workspace_id = r.workspace_id AND o.phone_e164 = r.phone_e164
             AND o.campaign_id <> r.campaign_id AND o.sent_at < r.sent_at
             AND o.sent_at > r.sent_at - interval '14 days'
           WHERE r.campaign_id = ${id}::uuid AND r.sent_at IS NOT NULL
           GROUP BY r.id, r.sent_at) g`),
  ]);
  const iso = (v: Date | string | null | undefined) =>
    v ? new Date(v).toISOString() : null;
  const pause = template.rows[0]?.pause;
  const before = earlier.rows[0];
  return {
    nth: pause === 'FIRST_PAUSE' ? 1 : pause === 'SECOND_PAUSE' ? 2 : null,
    until: iso(template.rows[0]?.until),
    firstStopAt: iso(stop.rows[0]?.at),
    earlierMessage:
      before && before.days !== null
        ? { people: Number(before.people), days: Number(before.days) }
        : null,
  };
}
