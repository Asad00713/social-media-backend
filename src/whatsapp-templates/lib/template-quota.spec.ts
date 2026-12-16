import { computeEditQuota } from './template-quota';

const NOW = new Date('2026-12-15T17:00:00Z');
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const iso = (d: Date) => d.toISOString();

describe('computeEditQuota', () => {
  it('fresh template: 1 today, 10 this month, no next time', () =>
    expect(computeEditQuota([], NOW)).toEqual({
      dayLeft: 1,
      monthLeft: 10,
      nextEditAt: null,
    }));

  it('edited 3 h ago: 0 today, next = that edit + 24 h', () => {
    const edit = ago(3 * HOUR_MS);
    expect(computeEditQuota([edit], NOW)).toEqual({
      dayLeft: 0,
      monthLeft: 9,
      nextEditAt: iso(new Date(edit.getTime() + DAY_MS)),
    });
  });

  it('two edits in 24 h: next counts from the newest', () => {
    const older = ago(20 * HOUR_MS);
    const newer = ago(2 * HOUR_MS);
    expect(computeEditQuota([newer, older], NOW).nextEditAt).toBe(
      iso(new Date(newer.getTime() + DAY_MS)),
    );
  });

  it('10 edits in 30 days: month 0, next = oldest of them + 30 d', () => {
    // Days 2..29 ago, newest first on purpose: the input order must not matter.
    const edits = [2, 5, 8, 11, 14, 17, 20, 23, 26, 29].map((d) =>
      ago(d * DAY_MS),
    );
    const oldest = edits[edits.length - 1];
    expect(computeEditQuota(edits, NOW)).toEqual({
      dayLeft: 1,
      monthLeft: 0,
      nextEditAt: iso(new Date(oldest.getTime() + 30 * DAY_MS)),
    });
  });

  it('more than 10 in the window: the one that must age out is the (n - 10)th oldest', () => {
    const edits = [2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24].map((d) =>
      ago(d * DAY_MS),
    );
    // 12 edits: the three oldest (24, 22, 20 days ago) must go; the third is 20 d.
    expect(computeEditQuota(edits, NOW).nextEditAt).toBe(
      iso(new Date(ago(20 * DAY_MS).getTime() + 30 * DAY_MS)),
    );
  });

  it('both used up: next is the later of the two', () => {
    const today = ago(1 * HOUR_MS);
    const rest = [3, 6, 9, 12, 15, 18, 21, 24, 27].map((d) => ago(d * DAY_MS));
    const q = computeEditQuota([today, ...rest], NOW);
    expect(q.dayLeft).toBe(0);
    expect(q.monthLeft).toBe(0);
    const dayNext = today.getTime() + DAY_MS;
    const monthNext = ago(27 * DAY_MS).getTime() + 30 * DAY_MS;
    expect(q.nextEditAt).toBe(iso(new Date(Math.max(dayNext, monthNext))));
    expect(monthNext).toBeGreaterThan(dayNext);
  });

  it('an edit 31 days ago does not count', () =>
    expect(computeEditQuota([ago(31 * DAY_MS)], NOW)).toEqual({
      dayLeft: 1,
      monthLeft: 10,
      nextEditAt: null,
    }));

  it('an edit exactly 24 h ago no longer blocks today', () => {
    const q = computeEditQuota([ago(DAY_MS)], NOW);
    expect(q.dayLeft).toBe(1);
    expect(q.monthLeft).toBe(9);
    expect(q.nextEditAt).toBeNull();
  });
});
