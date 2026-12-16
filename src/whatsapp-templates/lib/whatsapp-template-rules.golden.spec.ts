// whatsapp-template-rules.golden.json is a byte copy of FE-2's lib/rules-golden-cases.json; change it there and copy.
//
// The shared golden table (spec §6). Each case lists ALL of its applicable
// checklist rows, in row order, as `expect` (id → state and sub); `issues`
// lists its §6.2 field issues as rule + path (absent = none). The context is
// the frontend golden test's: name available, a ready account, a draft, after
// a submit attempt, no refused header file.

import { readFileSync } from 'fs';
import { join } from 'path';
import type { TemplateSpec } from '../types/template-spec.types';
import { READINESS_OK } from './__fixtures__/rules.fixtures';
import { bodyHash } from './category-hint';
import { validateTemplateSpec } from './whatsapp-template-rules';
import {
  categoryHintOf,
  checklistRows,
  type CheckState,
  type ChecklistRuleId,
  type RuleContext,
} from './whatsapp-template-rules-checklist';
import {
  fieldIssues,
  type FieldRuleId,
} from './whatsapp-template-rules-fields';

interface Expectation {
  state: CheckState;
  sub?: string;
}

export interface GoldenCase {
  id: string;
  spec: TemplateSpec;
  expect: Partial<Record<ChecklistRuleId, Expectation>>;
  /** Absent = the case has no field issue. */
  issues?: { path: string; rule: FieldRuleId }[];
}

const RAW = readFileSync(
  join(__dirname, 'whatsapp-template-rules.golden.json'),
  'utf8',
);
const CASES = JSON.parse(RAW) as GoldenCase[];
const NAME = 'weekend_box';

const contextFor = (spec: TemplateSpec): RuleContext => ({
  name: 'available',
  readiness: READINESS_OK,
  mode: 'draft',
  hasSubmitAttempt: true,
  headerRefused: false,
  categoryHint: categoryHintOf(spec),
});

const expectations = (golden: GoldenCase) =>
  Object.entries(golden.expect) as [ChecklistRuleId, Expectation][];

const isBlocking = (state: CheckState) => state === 'bad' || state === 'todo';

type PinnedRow = [ChecklistRuleId, CheckState, string | null];

const byCase = CASES.map((c) => [c.id, c] as const);

describe('rules golden table (shared with the frontend)', () => {
  it('holds the cases Task 4 names, each id once', () => {
    const ids = CASES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(
      expect.arrayContaining(['C1', 'C1b', 'C6a', 'C6a-kept', 'E1e', 'ADJ']),
    );
  });

  it('is 2-space JSON with a trailing newline, as the frontend writes it', () => {
    expect(RAW.replace(/\r\n/g, '\n')).toBe(
      `${JSON.stringify(CASES, null, 2)}\n`,
    );
  });

  it('C6a-kept stores the hash of its own body', () => {
    const kept = CASES.find((c) => c.id === 'C6a-kept');
    expect(kept?.spec.categoryHintDismissedFor).toBe(
      bodyHash(kept?.spec.body.text ?? ''),
    );
  });

  it.each(byCase)('%s matches the golden rows, in order', (_id, golden) => {
    const rows = checklistRows(golden.spec, contextFor(golden.spec), NAME);
    const pinned: PinnedRow[] = rows.map((r) => [r.id, r.state, r.sub ?? null]);
    const wanted: PinnedRow[] = expectations(golden).map(([id, want]) => [
      id,
      want.state,
      want.sub ?? null,
    ]);
    expect(pinned).toEqual(wanted);
  });

  it.each(byCase)(
    '%s has exactly its listed field issues, in order',
    (_id, golden) => {
      const found = fieldIssues(golden.spec, NAME).map(({ path, rule }) => ({
        path,
        rule,
      }));
      expect(found).toEqual(golden.issues ?? []);
    },
  );

  it.each(byCase)(
    '%s matches the shared golden table on submit',
    (_id, golden) => {
      const issues = validateTemplateSpec(golden.spec, {
        readiness: READINESS_OK,
      });
      const blocking = expectations(golden).filter(([, want]) =>
        isBlocking(want.state),
      );
      const wanted = [
        ...blocking.map(([id]) => id),
        ...(golden.issues ?? []).map((i) => i.rule),
      ];
      expect(issues.map((i) => i.rule).sort()).toEqual([...wanted].sort());
      // A blocking row's sub is the issue's message; `ok` and `warn` rows never come back.
      for (const [id, want] of blocking)
        if (want.sub !== undefined)
          expect(issues.find((i) => i.rule === id)?.message).toBe(want.sub);
      for (const issue of issues) {
        expect(issue.path).not.toBe('');
        expect(issue.path.startsWith('spec.')).toBe(false);
      }
    },
  );
});
