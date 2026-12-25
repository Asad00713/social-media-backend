// The days still to come of a campaign with follow-ups: people whose turn is
// days away have no place in line yet, so the plan is worked out each time.

import type { DbType } from '../drizzle/db';
import { loadLimitUse } from './audience.queries';
import type { LoadedCampaign, LoadedMessage } from './campaign.repository';
import type { ComingFollowUps } from './follow-up.queries';
import { planDays } from './lib/day-plan';
import { offerEndOf } from './lib/value-rules';
import { localDateOf } from '../planner/lib/workspace-time';
import type { PeopleCounts, ReportDay } from './report.queries';
import { perDayOf } from './run.queries';

/** `days` with everything still to go, if nobody else replies. */
export async function forecastDays(
  db: DbType,
  i: {
    row: LoadedCampaign;
    messages: LoadedMessage[];
    /** By message id. */
    counts: Map<string, PeopleCounts>;
    coming: Map<number, ComingFollowUps>;
    days: ReportDay[];
    timeZone: string;
    now: Date;
  },
): Promise<ReportDay[]> {
  const { campaign, wa } = i.row;
  const { timeZone, now } = i;
  const perDay = await perDayOf(db, wa.wabaId);
  const { others, usedBefore } = await loadLimitUse(db, {
    workspaceId: campaign.workspaceId,
    wabaId: wa.wabaId,
    campaignId: campaign.id,
    startAt: now,
    perDay,
    timeZone,
    turn: 1,
  });
  const today = localDateOf(now, timeZone);
  const waiting = (m: LoadedMessage) =>
    i.counts.get(m.message.id)?.waiting ?? 0;
  const [first, ...rest] = i.messages;
  const isQuietOff = wa.quietOffUntil !== null && wa.quietOffUntil > now;
  const plan = planDays({
    people: waiting(first),
    perDay,
    startAt: now,
    timeZone,
    quietHours: {
      ...wa.quietHours,
      enabled: wa.quietHours.enabled && !isQuietOff,
    },
    others,
    usedBefore,
    offerEnd: offerEndOf(first.message.rules),
    followUps: rest.map((m) => {
      const due = { ...i.coming.get(m.message.position)?.due };
      due[today] = (due[today] ?? 0) + waiting(m);
      return {
        gapDays: m.message.gapDays ?? 0,
        offerEnd: offerEndOf(m.message.rules),
        due,
      };
    }),
  });
  const days = new Map<string, ReportDay>();
  for (const d of i.days) {
    if (d.sent > 0) days.set(d.date, { ...d, waiting: 0, followUps: 0 });
  }
  for (const d of plan.days) {
    const { sent } = days.get(d.date) ?? { sent: 0 };
    if (sent === 0 && d.people === 0) continue;
    days.set(d.date, {
      date: d.date,
      sent,
      waiting: d.people,
      followUps: d.followUps,
    });
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
}
