// A launched repeat that hasn't started gets other days, another hour or other
// quiet hours. What a person decided about single times stays: one they left out
// stays out, and one with its own words keeps them, as long as its day exists.

import { and, eq, gt, inArray } from 'drizzle-orm';
import {
  whatsappCampaignRuns,
  whatsappCampaigns,
  type QuietHours,
  type Repeat,
  type WhatsAppCampaign,
  type WhatsAppCampaignRun,
} from '../drizzle/schema/whatsapp-campaigns.schema';
import type { Tx } from './audience.queries';
import { campaignError } from './campaign-errors';
import { openStart } from './lib/day-plan';
import {
  firstRepeatTime,
  repeatTimes,
  type RepeatTime,
} from './lib/repeat-times';
import { planNextTime } from './times.queries';

interface NewTimes {
  repeat: Repeat;
  quietHours: QuietHours;
}

const dayOf = (r: Repeat) => (r.every === 'month' ? r.monthDay : r.weekday);

const isSameDays = (a: Repeat | null, b: Repeat): boolean =>
  a !== null && a.every === b.every && dayOf(a) === dayOf(b);

const isComing = (run: WhatsAppCampaignRun) => !run.startedAt && !run.skippedAt;

/** `wa` as it was before the change. The campaign must be locked. */
export async function replanTimes(
  tx: Tx,
  wa: WhatsAppCampaign,
  i: NewTimes,
  timeZone: string,
  now: Date,
): Promise<void> {
  const { campaignId } = wa;
  const runs = await tx
    .select()
    .from(whatsappCampaignRuns)
    .where(eq(whatsappCampaignRuns.campaignId, campaignId))
    .orderBy(whatsappCampaignRuns.plannedAt);
  const repeatFrom =
    (await moveTimes(tx, wa, runs, i, timeZone, now)) ??
    (await rebuildTimes(tx, wa, runs, i, timeZone, now));
  const { next } = await planNextTime(
    tx,
    { campaignId, repeatFrom, stoppedAt: null, ...i },
    timeZone,
    now,
  );
  if (!next) {
    // One that was left out can still be brought back, so it isn't over.
    const [left] = await tx
      .select({ id: whatsappCampaignRuns.id })
      .from(whatsappCampaignRuns)
      .where(
        and(
          eq(whatsappCampaignRuns.campaignId, campaignId),
          eq(whatsappCampaignRuns.skipReason, 'user'),
          gt(whatsappCampaignRuns.plannedAt, now),
        ),
      )
      .limit(1);
    if (!left) throw campaignError('START_PASSED');
  }
  await tx
    .update(whatsappCampaigns)
    .set({ repeatFrom, ...(next ? { startAt: next.plannedAt } : {}) })
    .where(eq(whatsappCampaigns.campaignId, campaignId));
}

/**
 * The same days: every time keeps its number, only its moment moves. Null when
 * one would have to go at a moment that has just passed.
 */
async function moveTimes(
  tx: Tx,
  wa: WhatsAppCampaign,
  runs: WhatsAppCampaignRun[],
  i: NewTimes,
  timeZone: string,
  now: Date,
): Promise<string | null> {
  if (wa.sendMode !== 'repeat' || !wa.repeatFrom) return null;
  if (!isSameDays(wa.repeat, i.repeat)) return null;
  const times = new Map(
    repeatTimes(i.repeat, wa.repeatFrom, timeZone).map((t) => [
      t.number,
      openStart(t.at, timeZone, i.quietHours),
    ]),
  );
  const hasJustPassed = runs.some((run) => {
    const at = times.get(run.number);
    return isComing(run) && at && at <= now && run.plannedAt > now;
  });
  if (hasJustPassed) return null;
  const after = runs.filter((r) => !times.has(r.number)).map((r) => r.id);
  if (after.length > 0) {
    await tx
      .delete(whatsappCampaignRuns)
      .where(
        and(
          eq(whatsappCampaignRuns.campaignId, wa.campaignId),
          inArray(whatsappCampaignRuns.id, after),
        ),
      );
  }
  for (const run of runs) {
    const plannedAt = times.get(run.number);
    if (!plannedAt || !(isComing(run) || run.skipReason === 'user')) continue;
    await tx
      .update(whatsappCampaignRuns)
      .set({ plannedAt })
      .where(eq(whatsappCampaignRuns.id, run.id));
  }
  return wa.repeatFrom;
}

/** Other days: the times are counted anew, from the first one still ahead. */
async function rebuildTimes(
  tx: Tx,
  wa: WhatsAppCampaign,
  runs: WhatsAppCampaignRun[],
  i: NewTimes,
  timeZone: string,
  now: Date,
): Promise<string> {
  const first = firstRepeatTime(i.repeat, now, timeZone);
  if (!first) throw campaignError('START_PASSED');
  const dates = new Map(
    wa.sendMode === 'repeat' && wa.repeat && wa.repeatFrom
      ? repeatTimes(wa.repeat, wa.repeatFrom, timeZone).map((t) => [
          t.number,
          t.date,
        ])
      : [],
  );
  const times = repeatTimes(i.repeat, first.date, timeZone);
  const own = new Map<string, WhatsAppCampaignRun>();
  for (const run of runs) {
    const date = dates.get(run.number);
    const isOwn = run.skipReason === 'user' || run.rules !== null;
    if (date && isOwn) own.set(date, run);
  }
  await tx
    .delete(whatsappCampaignRuns)
    .where(eq(whatsappCampaignRuns.campaignId, wa.campaignId));

  const last = times.reduce((n, t) => (own.has(t.date) ? t.number : n), 0);
  // The words of the next one were just written: another day keeps them.
  const next = runs.find(isComing);
  const isDayGone = !times.some((t) => t.date === dates.get(next?.number ?? 0));
  const moved = isDayGone ? (next?.rules ?? null) : null;
  const rowOf = (t: RepeatTime) => {
    const before = own.get(t.date);
    const isSkipped = before?.skipReason === 'user';
    return {
      campaignId: wa.campaignId,
      number: t.number,
      plannedAt: openStart(t.at, timeZone, i.quietHours),
      rules: before?.rules ?? null,
      skippedAt: isSkipped ? before.skippedAt : null,
      skipReason: isSkipped ? before.skipReason : null,
    };
  };
  const all = times.map(rowOf);
  const heir = moved ? all.find((r) => !r.skippedAt) : undefined;
  if (heir) heir.rules ??= moved;
  const rows = all.slice(0, Math.max(last, heir?.number ?? 0));
  if (rows.length > 0) await tx.insert(whatsappCampaignRuns).values(rows);
  return first.date;
}
