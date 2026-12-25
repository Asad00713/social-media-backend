import {
  createPlanTools,
  PLAN_MAX_STEP_ID,
  PLAN_MAX_STEP_LABEL,
  PLAN_MAX_STEP_NOTE,
  PLAN_MAX_STEPS,
  PLAN_MAX_TITLE,
  validatePlan,
} from './plan.tools';
import { policyFor } from './tool-policy';
import type { ToolContext } from '../maestro.types';

const ctx: ToolContext = { userId: 'u-1', workspaceId: 'ws-1' };
const [tool] = createPlanTools();

const step = (id: string, status: string, extra: object = {}) => ({
  id,
  label: `Step ${id}`,
  status,
  ...extra,
});

async function run(args: Record<string, unknown>) {
  return (await tool.handler(args, ctx)) as Record<string, unknown>;
}

describe('update_plan', () => {
  it('is a read (R0, any member), declared inline', () => {
    expect(tool.name).toBe('update_plan');
    expect(policyFor(tool.policy!, {})).toEqual({ access: 'read', risk: 'R0' });
  });

  it('echoes the FULL snapshot it was sent, in order', async () => {
    const steps = [
      step('needs', 'done'),
      step('image', 'blocked', { note: 'Waiting for your pick' }),
      step('caption', 'pending'),
      step('tags', 'skipped', { note: 'Not on LinkedIn' }),
    ];
    expect(await run({ title: 'Instagram post', steps })).toEqual({
      kind: 'plan',
      ok: true,
      plan: { title: 'Instagram post', steps },
    });
  });

  it('keeps nothing but the contract fields, trimmed', async () => {
    const out = await run({
      title: '  Post  ',
      extra: 'x',
      steps: [
        { id: ' a ', label: ' Find ', status: 'active', note: '  ', x: 1 },
      ],
    });
    expect(out).toEqual({
      kind: 'plan',
      ok: true,
      plan: {
        title: 'Post',
        steps: [{ id: 'a', label: 'Find', status: 'active' }],
      },
    });
  });

  it('allows one active step, and refuses two by name', async () => {
    expect(
      await run({ steps: [step('a', 'active'), step('b', 'pending')] }),
    ).toMatchObject({ ok: true });
    const out = await run({
      steps: [step('a', 'active'), step('b', 'active'), step('c', 'done')],
    });
    expect(out).toMatchObject({ kind: 'plan', ok: false });
    expect(out.message).toMatch(/Only one step may be active.*a, b/);
  });

  it('allows a plan with no active step (all done, or waiting)', async () => {
    expect(
      await run({ steps: [step('a', 'done'), step('b', 'blocked')] }),
    ).toMatchObject({ ok: true });
  });

  it.each([
    ['no steps', { steps: [] }, /1 to 10 steps/],
    ['steps missing', {}, /whole plan/],
    [
      'too many steps',
      {
        steps: Array.from({ length: PLAN_MAX_STEPS + 1 }, (_, i) =>
          step(`s${i}`, 'pending'),
        ),
      },
      /at most 10 steps/,
    ],
    [
      'a long title',
      { title: 'x'.repeat(PLAN_MAX_TITLE + 1), steps: [step('a', 'done')] },
      /title is at most 80/,
    ],
    [
      'a long id',
      { steps: [step('x'.repeat(PLAN_MAX_STEP_ID + 1), 'done')] },
      /id is at most 40/,
    ],
    [
      'a long label',
      {
        steps: [
          {
            id: 'a',
            label: 'x'.repeat(PLAN_MAX_STEP_LABEL + 1),
            status: 'done',
          },
        ],
      },
      /label is at most 80/,
    ],
    [
      'a long note',
      {
        steps: [
          step('a', 'done', { note: 'x'.repeat(PLAN_MAX_STEP_NOTE + 1) }),
        ],
      },
      /note is at most 140/,
    ],
    [
      'an unknown status',
      { steps: [step('a', 'in_progress')] },
      /status is one of/,
    ],
    [
      'a missing label',
      { steps: [{ id: 'a', status: 'done' }] },
      /needs a label/,
    ],
    [
      'a missing id',
      { steps: [{ label: 'A', status: 'done' }] },
      /needs an id/,
    ],
    [
      'a duplicate id',
      { steps: [step('a', 'done'), step('a', 'pending')] },
      /unique; "a" is used twice/,
    ],
  ])('refuses %s with a clear message', async (_name, args, message) => {
    const out = await run(args as Record<string, unknown>);
    expect(out.ok).toBe(false);
    expect(out.kind).toBe('plan');
    expect(out.message).toMatch(message);
    expect(out).not.toHaveProperty('plan');
  });

  it('takes the limits exactly (edges pass)', () => {
    const checked = validatePlan({
      title: 'x'.repeat(PLAN_MAX_TITLE),
      steps: Array.from({ length: PLAN_MAX_STEPS }, (_, i) => ({
        id: `${i}`.padEnd(PLAN_MAX_STEP_ID, 'x'),
        label: 'l'.repeat(PLAN_MAX_STEP_LABEL),
        status: i === 0 ? 'active' : 'pending',
        note: 'n'.repeat(PLAN_MAX_STEP_NOTE),
      })),
    });
    expect(checked.ok).toBe(true);
  });

  it('tells the model to send the whole plan and to stop at a checkpoint', () => {
    expect(tool.description).toMatch(/FULL plan on every call/);
    expect(tool.description).toMatch(/At most ONE step is active/);
    expect(tool.description).toMatch(/blocked.*then end your turn/);
    expect(tool.description).toMatch(/Never for a short task/);
  });
});
