import {
  isAwaitingUserResult,
  planContinuationReason,
  recordToolOutcome,
  type PlanTurnState,
} from './plan-continuation';
import type { MaestroPlan, PlanStepStatus } from '../tools/plan.tools';
import type { ToolContext } from '../maestro.types';

/** The production plan: image done, caption and post never started. */
function plan(...statuses: PlanStepStatus[]): MaestroPlan {
  const labels = ['Create image', 'Write caption', 'Create post', 'Extra'];
  return {
    title: 'Instagram post',
    steps: statuses.map((status, i) => ({
      id: `s${i}`,
      label: labels[i],
      status,
    })),
  };
}

describe('planContinuationReason', () => {
  it('sends back a turn that stopped with steps left and nothing waiting', () => {
    const reason = planContinuationReason({
      plan: plan('done', 'pending', 'active'),
    });
    expect(reason).not.toBeNull();
    // Names what is left, not what is done.
    expect(reason).toContain('"Write caption", "Create post" are not done');
    expect(reason).not.toContain('"Create image"');
    // Says how to finish a post, and what to do when it cannot.
    expect(reason).toContain('compose_post');
    expect(reason).toContain('mark that step blocked');
    expect(reason).toContain('do not retry a failed tool');
    expect(reason).toContain('never schedule or publish');
  });

  it('uses the singular for one step left', () => {
    expect(
      planContinuationReason({ plan: plan('done', 'done', 'active') }),
    ).toContain('"Create post" is not done');
  });

  it('is null with no plan this turn (a replayed plan may be a dropped task)', () => {
    expect(planContinuationReason({})).toBeNull();
    expect(planContinuationReason(undefined)).toBeNull();
  });

  it('is null when every step is done or skipped', () => {
    expect(
      planContinuationReason({ plan: plan('done', 'skipped', 'done') }),
    ).toBeNull();
  });

  it('is null at a checkpoint: a step is blocked', () => {
    expect(
      planContinuationReason({ plan: plan('done', 'blocked', 'pending') }),
    ).toBeNull();
  });

  it('is null when the turn asked a question or showed a pick grid', () => {
    expect(
      planContinuationReason({
        plan: plan('active', 'pending', 'pending'),
        awaitingUser: true,
      }),
    ).toBeNull();
  });

  it('is null when the last tool failed: the model is reporting it', () => {
    expect(
      planContinuationReason({
        plan: plan('done', 'active', 'pending'),
        lastToolFailed: true,
      }),
    ).toBeNull();
  });
});

describe('isAwaitingUserResult', () => {
  it.each([
    ['an ask_user / confirm card', { kind: 'question', questions: [] }],
    [
      'a selectable picture',
      { kind: 'generated_image', ok: true, selectable: true },
    ],
    [
      'a selectable batch with a picture in it',
      {
        kind: 'generated_images',
        ok: true,
        selectable: true,
        items: [{ ok: false }, { ok: true }],
      },
    ],
    [
      'a selectable stock grid with results',
      { kind: 'media', selectable: true, items: [{ id: 'x' }] },
    ],
  ])('true for %s', (_label, data) => {
    expect(isAwaitingUserResult(data)).toBe(true);
  });

  it.each([
    ['a picture that is not selectable', { kind: 'generated_image', ok: true }],
    [
      'a failed selectable picture',
      { kind: 'generated_image', ok: false, selectable: true },
    ],
    [
      'a selectable batch where every picture failed',
      {
        kind: 'generated_images',
        ok: true,
        selectable: true,
        items: [{ ok: false }],
      },
    ],
    [
      'an empty selectable stock grid',
      { kind: 'media', selectable: true, items: [] },
    ],
    ['a plan', { kind: 'plan', ok: true }],
    ['nothing', null],
  ])('false for %s', (_label, data) => {
    expect(isAwaitingUserResult(data)).toBe(false);
  });
});

describe('recordToolOutcome', () => {
  const ctx = (): ToolContext => ({
    userId: 'u',
    workspaceId: 'w',
    turn: { tainted: false },
  });
  const state = (c: ToolContext): PlanTurnState => c.turn!;

  it('keeps the LAST valid update_plan snapshot', () => {
    const c = ctx();
    recordToolOutcome(
      c,
      'update_plan',
      { kind: 'plan', ok: true, plan: plan('active', 'pending') },
      false,
    );
    recordToolOutcome(
      c,
      'update_plan',
      { kind: 'plan', ok: true, plan: plan('done', 'active') },
      false,
    );
    // A rejected call does not replace the drawn plan.
    recordToolOutcome(
      c,
      'update_plan',
      { kind: 'plan', ok: false, message: 'bad' },
      false,
    );
    expect(state(c).plan?.steps.map((s) => s.status)).toEqual([
      'done',
      'active',
    ]);
  });

  it('a plan-shaped result from another tool is not a plan', () => {
    const c = ctx();
    recordToolOutcome(
      c,
      'ask_user',
      { kind: 'plan', ok: true, plan: plan('active') },
      false,
    );
    expect(state(c).plan).toBeUndefined();
  });

  it('remembers a question for the rest of the turn', () => {
    const c = ctx();
    recordToolOutcome(c, 'ask_user', { kind: 'question' }, false);
    recordToolOutcome(c, 'platform_requirements', { ok: true }, false);
    expect(state(c).awaitingUser).toBe(true);
  });

  it('tracks whether the LATEST call failed', () => {
    const c = ctx();
    recordToolOutcome(c, 'generate_image', null, true);
    expect(state(c).lastToolFailed).toBe(true);
    recordToolOutcome(c, 'update_plan', { kind: 'plan', ok: true }, false);
    expect(state(c).lastToolFailed).toBe(false);
    recordToolOutcome(
      c,
      'generate_image',
      { kind: 'generated_image', ok: false, message: 'out of credits' },
      false,
    );
    expect(state(c).lastToolFailed).toBe(true);
    recordToolOutcome(
      c,
      'generate_images',
      { kind: 'generated_images', ok: true, items: [{ ok: false }] },
      false,
    );
    expect(state(c).lastToolFailed).toBe(true);
  });

  it('leaves a context with no turn state alone', () => {
    const c: ToolContext = { userId: 'u', workspaceId: 'w' };
    recordToolOutcome(c, 'ask_user', { kind: 'question' }, false);
    expect(c.turn).toBeUndefined();
  });
});
