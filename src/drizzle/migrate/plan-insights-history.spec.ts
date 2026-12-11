import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findTransactionControl, readMigrations } from './runner';

/**
 * 0105 sets Insights history per plan: FREE 30, BASIC 90, PRO 365, MAX 730.
 *
 * Production plan rows change only through a migration (the seed never runs
 * there), so this file IS the price list for history depth. Read as text, like
 * the other migration specs here: what can go wrong without a database is the
 * file itself — a value typo, a missing WHERE that rewrites every plan, a
 * stray transaction keyword that stops the boot, or a seed that drifts from
 * what production actually holds.
 */

const ROOT = process.cwd();
const NAME = '0105_plan_insights_history_days.sql';

/** What the owner agreed on 2026-12-11. */
const AGREED: Record<string, number> = {
  FREE: 30,
  BASIC: 90,
  PRO: 365,
  MAX: 730,
};

/** The executable statements, `--` comments removed, whitespace collapsed. */
function statementsOf(sql: string): string[] {
  return sql
    .replace(/--.*$/gm, '')
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

const SET_DAYS =
  /^UPDATE plans SET features = jsonb_set\(coalesce\(features, '\{\}'::jsonb\), '\{insightsHistoryDays\}', '(\d+)'::jsonb\) WHERE code = '([A-Z]+)'(.*)$/;

describe('0105 plan insights history days', () => {
  // The runner's own reader: this throws if the file carries transaction
  // control, which would refuse to boot every instance.
  const files = readMigrations(join(ROOT, 'drizzle', 'migrations'));
  const file = files.find((f) => f.name === NAME);
  const statements = statementsOf(file?.sql ?? '');

  it('is a migration the boot runner accepts', () => {
    expect(file).toBeDefined();
    expect(findTransactionControl(file!.sql)).toEqual([]);
  });

  it('is the only 0105', () => {
    // Two files with one number run in name order and read as one change in
    // every conversation about them.
    expect(files.filter((f) => f.name.startsWith('0105_'))).toHaveLength(1);
  });

  it('bounds its lock wait first', () => {
    expect(statements[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('only updates plans, each statement scoped to one plan code', () => {
    // A data change and nothing else. A bare `UPDATE plans SET ...` with no
    // WHERE would give every plan the same depth, Free included.
    const updates = statements.slice(1);
    expect(updates).toHaveLength(5);
    for (const s of updates) {
      expect(s).toMatch(SET_DAYS);
    }
    expect(file!.sql.replace(/--.*$/gm, '')).not.toMatch(
      /\b(CREATE|ALTER|DROP|INSERT|DELETE|TRUNCATE)\b/i,
    );
  });

  it('writes the agreed days for FREE, BASIC, PRO and MAX, unconditionally', () => {
    const written: Record<string, number> = {};
    for (const s of statements.slice(1)) {
      const m = SET_DAYS.exec(s);
      if (m && m[2] !== 'ENTERPRISE') {
        // Nothing after the code: these four are fixed values, not "raise if
        // lower", so a stale or hand-edited row is corrected too.
        expect(m[3]).toBe('');
        written[m[2]] = Number(m[1]);
      }
    }
    expect(written).toEqual(AGREED);
  });

  it('raises ENTERPRISE to 730 only when it is missing or a limit below 730', () => {
    const enterprise = statements
      .slice(1)
      .map((s) => SET_DAYS.exec(s))
      .find((m) => m?.[2] === 'ENTERPRISE');
    expect(enterprise).toBeDefined();
    expect(Number(enterprise![1])).toBe(730);

    const condition = enterprise![3];
    // Never casts a non-number: the cast sits behind a type check inside a
    // CASE, the one construct whose evaluation order Postgres promises.
    expect(condition).toMatch(
      /^ AND CASE WHEN jsonb_typeof\(features -> 'insightsHistoryDays'\) = 'number' THEN /,
    );
    // A positive limit below 730 is raised...
    expect(condition).toContain(
      "(features ->> 'insightsHistoryDays')::numeric < 730",
    );
    // ...but 0 and below mean "no limit" to the reader and are left alone.
    expect(condition).toContain(
      "(features ->> 'insightsHistoryDays')::numeric > 0",
    );
    // Missing or not a number: the owner's default.
    expect(condition).toMatch(/ ELSE true END$/);
  });

  it('gives each plan more history than the one below it', () => {
    const ladder = ['FREE', 'BASIC', 'PRO', 'MAX'].map((c) => AGREED[c]);
    expect(ladder).toEqual([...ladder].sort((a, b) => a - b));
    expect(new Set(ladder).size).toBe(ladder.length);
  });

  it('matches what the seed writes, so a fresh database agrees with production', () => {
    const seed = readFileSync(
      join(ROOT, 'src', 'drizzle', 'seeds', 'plans.seed.ts'),
      'utf8',
    );
    const seeded: Record<string, number> = {};
    // Each plan object opens with `code: 'X'`; its features follow before the
    // next plan's code.
    const blocks = seed.split(/\bcode: '/).slice(1);
    for (const block of blocks) {
      const code = block.slice(0, block.indexOf("'"));
      const days = /insightsHistoryDays: (\d+)/.exec(block);
      if (days) seeded[code] = Number(days[1]);
    }
    expect(seeded).toEqual(AGREED);
  });
});
