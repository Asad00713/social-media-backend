// Meta's edit allowance for an APPROVED template (spec §2.1 EDIT_QUOTA):
// one edit in any 24 hours, ten in any 30 days. Counted from our own `edited`
// events (`countsTowardQuota`); edits made in WhatsApp Manager are invisible,
// so Meta's own refusal stays the backstop (spec §4).

import type { EditQuota } from '../types/template-api.types';

const HOUR_MS = 60 * 60 * 1000;
const DAY_WINDOW_MS = 24 * HOUR_MS;
const MONTH_WINDOW_MS = 30 * 24 * HOUR_MS;
const EDITS_PER_MONTH = 10;

/**
 * `dayLeft` 0 when an edit falls in the last 24 h; `monthLeft` = 10 minus
 * the edits in the last 30 d. `nextEditAt` (ISO) when either is 0: the
 * newest edit in 24 h + 24 h, or the edit that has to age out of the 30 d
 * window + 30 d; both = the later one.
 */
export function computeEditQuota(editTimes: Date[], now: Date): EditQuota {
  const at = now.getTime();
  const inMonth = editTimes
    .map((d) => d.getTime())
    .filter((t) => at - t < MONTH_WINDOW_MS)
    .sort((a, b) => a - b);
  const inDay = inMonth.filter((t) => at - t < DAY_WINDOW_MS);

  const dayLeft: 0 | 1 = inDay.length > 0 ? 0 : 1;
  const monthLeft = Math.max(0, EDITS_PER_MONTH - inMonth.length);

  const waits: number[] = [];
  if (dayLeft === 0) waits.push(inDay[inDay.length - 1] + DAY_WINDOW_MS);
  if (monthLeft === 0) {
    // With n edits in the window, the (n - 10)th oldest must age out
    // before the count drops below 10.
    waits.push(inMonth[inMonth.length - EDITS_PER_MONTH] + MONTH_WINDOW_MS);
  }

  return {
    dayLeft,
    monthLeft,
    nextEditAt:
      waits.length === 0 ? null : new Date(Math.max(...waits)).toISOString(),
  };
}
