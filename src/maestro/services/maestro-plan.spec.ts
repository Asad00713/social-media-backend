import {
  maestroPlanOf,
  planChecklistText,
  planHistoryNote,
  storedPlanOf,
} from './maestro-plan';

const plan = {
  title: 'Instagram post',
  steps: [
    { id: 'needs', label: 'Check Instagram rules', status: 'done' as const },
    {
      id: 'image',
      label: 'Pick an image',
      status: 'blocked' as const,
      note: 'Waiting for your pick',
    },
    { id: 'caption', label: 'Write the caption', status: 'pending' as const },
    {
      id: 'tags',
      label: 'Add hashtags',
      status: 'skipped' as const,
      note: 'No hashtags wanted',
    },
  ],
};

describe('maestroPlanOf', () => {
  it('keeps a drawn plan, through the validator', () => {
    expect(
      maestroPlanOf('update_plan', { kind: 'plan', ok: true, plan, x: 1 }),
    ).toEqual(plan);
  });

  it.each([
    ['another tool', 'show_chart', { kind: 'plan', ok: true, plan }],
    ['a refusal', 'update_plan', { kind: 'plan', ok: false, message: 'x' }],
    ['another kind', 'update_plan', { kind: 'chart', ok: true, plan }],
    [
      'an invalid plan',
      'update_plan',
      {
        kind: 'plan',
        ok: true,
        plan: {
          steps: [
            { id: 'a', label: 'A', status: 'active' },
            { id: 'b', label: 'B', status: 'active' },
          ],
        },
      },
    ],
    ['nothing', 'update_plan', null],
  ])('stores nothing for %s', (_n, tool, data) => {
    expect(maestroPlanOf(tool, data)).toBeNull();
  });
});

describe('storedPlanOf', () => {
  it('reads maestroPlan off a row, or null', () => {
    expect(storedPlanOf({ maestroPlan: plan })).toEqual(plan);
    expect(storedPlanOf({})).toBeNull();
    expect(storedPlanOf(null)).toBeNull();
    expect(storedPlanOf({ maestroPlan: { steps: [] } })).toBeNull();
  });
});

describe('planChecklistText (the bridges)', () => {
  it('is the title, then one ✓ / → / ○ line per step', () => {
    expect(planChecklistText(plan)).toBe(
      [
        'Instagram post',
        '✓ Check Instagram rules',
        '→ Pick an image — Waiting for your pick',
        '○ Write the caption',
        '✓ Add hashtags (skipped: No hashtags wanted)',
      ].join('\n'),
    );
  });

  it('marks the active step →, and has no title line without a title', () => {
    expect(
      planChecklistText({
        steps: [
          { id: 'a', label: 'A', status: 'active' },
          { id: 'b', label: 'B', status: 'pending' },
        ],
      }),
    ).toBe('→ A\n○ B');
  });

  it('is plain text: no Markdown a bridge would show literally', () => {
    expect(planChecklistText(plan)).not.toMatch(/[*#[\]`]|- \[/);
  });
});

describe('planHistoryNote (carry-over)', () => {
  it('names every step by id and status, and how to continue', () => {
    const note = planHistoryNote(plan);
    for (const s of plan.steps) {
      expect(note).toContain(`${s.id} "${s.label}" ${s.status}`);
    }
    expect(note).toContain('(Waiting for your pick)');
    expect(note).toContain('"Instagram post"');
    expect(note).toMatch(/call update_plan with the whole plan/);
    expect(note).toMatch(/^\[.*\]$/);
  });
});
