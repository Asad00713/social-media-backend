import {
  FINISH_INSTRUCTION,
  carriedPlan,
  checkpointRefusal,
  isAwaitingUserResult,
  isLongTaskRunning,
  isPickGridResult,
  isTaskOpen,
  planContinuationReason,
  recordToolOutcome,
  withFinishInstruction,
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

describe('planContinuationReason at a picture checkpoint', () => {
  const pickPlan = (...statuses: PlanStepStatus[]): MaestroPlan => ({
    steps: statuses.map((status, i) => ({
      id: `s${i}`,
      label: ['Check Instagram rules', 'Pick an image', 'Write caption'][i],
      status,
    })),
  });

  it('a pick grid with no blocked step: sent back once to block the pick step', () => {
    const reason = planContinuationReason({
      plan: pickPlan('done', 'active', 'pending'),
      awaitingUser: true,
      pickShown: true,
    });
    expect(reason).toContain(
      '"Pick an image" blocked with the note "Waiting for your pick"',
    );
    expect(reason).toContain('Call no other tool and write no text');
  });

  it('names the first unfinished step when no label says pick/image', () => {
    const generic = planContinuationReason({
      plan: {
        steps: [
          { id: 'a', label: 'Draft it', status: 'active' },
          { id: 'b', label: 'Send it', status: 'pending' },
        ],
      },
      awaitingUser: true,
      pickShown: true,
    });
    expect(generic).toContain('"Draft it" blocked');
  });

  it('is null once the step is blocked, or with nothing left', () => {
    expect(
      planContinuationReason({
        plan: pickPlan('done', 'blocked', 'pending'),
        awaitingUser: true,
        pickShown: true,
      }),
    ).toBeNull();
    expect(
      planContinuationReason({
        plan: pickPlan('done', 'done', 'done'),
        awaitingUser: true,
        pickShown: true,
      }),
    ).toBeNull();
  });

  it('leaves an ask_user card alone (it is its own waiting state)', () => {
    expect(
      planContinuationReason({
        plan: pickPlan('active', 'pending', 'pending'),
        awaitingUser: true,
      }),
    ).toBeNull();
  });

  it('never for a grid with no plan this turn', () => {
    expect(
      planContinuationReason({ awaitingUser: true, pickShown: true }),
    ).toBeNull();
  });
});

describe('isLongTaskRunning', () => {
  it("true while this turn's plan has work left, blocked steps included", () => {
    expect(isLongTaskRunning({ plan: plan('done', 'pending') })).toBe(true);
    expect(isLongTaskRunning({ plan: plan('done', 'blocked') })).toBe(true);
  });

  it('false with no plan this turn, or a finished one', () => {
    // An earlier reply's unfinished plan is not on the turn at all: a user
    // who moved on ("make an image of a cat") gets an ordinary picture.
    expect(isLongTaskRunning(undefined)).toBe(false);
    expect(isLongTaskRunning({})).toBe(false);
    expect(isLongTaskRunning({ plan: plan('done', 'skipped') })).toBe(false);
  });
});

describe('recordToolOutcome and pick grids', () => {
  it('a selectable grid marks pickShown; a question does not', () => {
    const c: ToolContext = {
      userId: 'u',
      workspaceId: 'w',
      turn: { tainted: false },
    };
    recordToolOutcome(c, 'ask_user', { kind: 'question' }, false);
    expect(c.turn!.pickShown).toBeUndefined();
    recordToolOutcome(
      c,
      'generate_image',
      { kind: 'generated_image', ok: true, selectable: true },
      false,
    );
    expect(c.turn!.pickShown).toBe(true);
    expect(isPickGridResult({ kind: 'question' })).toBe(false);
  });
});

describe('checkpointRefusal', () => {
  const running = plan('done', 'active', 'pending');

  it('after a pick grid in a long task, runs nothing but update_plan', () => {
    const turn = { plan: running, awaitingUser: true, pickShown: true };
    const refusal = checkpointRefusal(turn, 'compose_post');
    expect(refusal).toMatchObject({ ok: false, refused: true });
    expect(refusal?.message).toContain('the user has not picked a picture yet');
    expect(checkpointRefusal(turn, 'update_plan')).toBeNull();
  });

  it('after a question in a long task, will not let the model answer it itself', () => {
    const refusal = checkpointRefusal(
      { plan: running, awaitingUser: true },
      'generate_images',
    );
    expect(refusal?.message).toContain('you asked the user a question');
  });

  it('never outside a long task, nor before the turn waits on the user', () => {
    expect(
      checkpointRefusal({ awaitingUser: true }, 'compose_post'),
    ).toBeNull();
    expect(
      checkpointRefusal(
        { plan: plan('done', 'done'), awaitingUser: true },
        'compose_post',
      ),
    ).toBeNull();
    expect(checkpointRefusal({ plan: running }, 'compose_post')).toBeNull();
    expect(checkpointRefusal(undefined, 'compose_post')).toBeNull();
  });

  it('a refusal is not a failure: the turn may still be sent back', () => {
    const c: ToolContext = {
      userId: 'u',
      workspaceId: 'w',
      turn: { tainted: false },
    };
    recordToolOutcome(
      c,
      'generate_image',
      { ok: false, refused: true, message: 'use generate_images' },
      false,
    );
    expect(c.turn!.lastToolFailed).toBe(false);
  });
});

describe('isTaskOpen', () => {
  it("this turn's plan decides when there is one", () => {
    expect(isTaskOpen({ plan: plan('done', 'pending') })).toBe(true);
    expect(
      isTaskOpen({ plan: plan('done', 'done'), priorPlan: plan('active') }),
    ).toBe(false);
  });

  it("otherwise the last reply's plan, blocked steps included", () => {
    expect(isTaskOpen({ priorPlan: plan('done', 'blocked') })).toBe(true);
    expect(isTaskOpen({ priorPlan: plan('done', 'skipped') })).toBe(false);
    expect(isTaskOpen({})).toBe(false);
    expect(isTaskOpen(undefined)).toBe(false);
  });

  it('a carried plan refuses no other tool, and is not nudged past a card', () => {
    const turn = {
      priorPlan: plan('done', 'blocked', 'pending'),
      awaitingUser: true,
    };
    expect(checkpointRefusal(turn, 'compose_post')).toBeNull();
    expect(planContinuationReason(turn)).toBeNull();
    expect(isLongTaskRunning(turn)).toBe(false);
  });
});

describe('withFinishInstruction', () => {
  const draft = {
    kind: 'post',
    ok: true,
    action: 'drafted',
    post: { id: '1' },
  };
  const running = { plan: plan('done', 'active') };

  it('tells the model how to end when a long task saves its draft', () => {
    expect(withFinishInstruction(running, draft)).toEqual({
      ...draft,
      instruction: FINISH_INSTRUCTION,
    });
  });

  it('sees the draft inside the wrapper compose_post returns', () => {
    const wrapped = { kind: 'refs', refs: [], data: draft };
    expect(withFinishInstruction(running, wrapped)).toEqual({
      ...wrapped,
      instruction: FINISH_INSTRUCTION,
    });
    const other = { kind: 'refs', refs: [], data: { channels: [] } };
    expect(withFinishInstruction(running, other)).toBe(other);
  });

  it('leaves every other result as it came', () => {
    const scheduled = { ...draft, action: 'scheduled' };
    const failed = { kind: 'post', ok: false, message: 'no channel' };
    expect(withFinishInstruction(running, scheduled)).toBe(scheduled);
    expect(withFinishInstruction(running, failed)).toBe(failed);
    // No plan, or a finished one: a plain "save this as a draft".
    expect(withFinishInstruction(undefined, draft)).toBe(draft);
    expect(withFinishInstruction({}, draft)).toBe(draft);
    expect(withFinishInstruction({ plan: plan('done') }, draft)).toBe(draft);
  });
});

describe('carriedPlan', () => {
  const waiting = plan('done', 'blocked', 'pending');

  it('is under way again when the user answers or picks', () => {
    const on = plan('done', 'active', 'pending');
    expect(carriedPlan(waiting, { asked: true, picked: false })).toEqual(on);
    expect(carriedPlan(waiting, { asked: false, picked: true })).toEqual(on);
  });

  it('is null for a new request, a finished plan, or none', () => {
    expect(carriedPlan(waiting, { asked: false, picked: false })).toBeNull();
    expect(
      carriedPlan(plan('done', 'skipped'), { asked: true, picked: true }),
    ).toBeNull();
    expect(carriedPlan(null, { asked: true, picked: true })).toBeNull();
  });

  it('holds a turn that never ticked it: sent back, and told how to end', () => {
    // Live: the pick turn saved the draft and stopped, the card still
    // "Waiting for your pick".
    const priorPlan = plan('done', 'active', 'pending');
    expect(planContinuationReason({ priorPlan })).toContain('"Write caption"');
    const draft = { kind: 'post', ok: true, action: 'drafted' };
    expect(withFinishInstruction({ priorPlan }, draft)).toHaveProperty(
      'instruction',
    );
    // The turn's own plan wins once it is drawn.
    expect(
      planContinuationReason({ priorPlan, plan: plan('done', 'done') }),
    ).toBeNull();
  });
});
