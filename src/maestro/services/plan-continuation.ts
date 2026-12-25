/**
 * A long task must not end half done.
 *
 * In production a Haiku turn drew a 3-step plan for "make me an Instagram
 * post", made the picture, wrote the caption in prose and ended the turn with
 * "Would you like me to adjust the tone?" — two steps never done and no post
 * card. The prompt already said "finish with compose_post"; a prompt can only
 * ask. This is the check that runs when the model stops: if the plan it drew
 * THIS turn still has work in it and nothing is waiting on the user, the
 * runtime sends it back once to finish (the Agent SDK's Stop hook with
 * `decision: 'block'`; the Messages API runtime one more round).
 *
 * Hand-rolled (product-specific): the plan card and its checkpoints are ours.
 *
 * Deliberately conservative — a nudge the model did not need costs a round,
 * a nudge at the wrong moment does the wrong thing:
 *   - only a plan drawn THIS turn counts, or the last reply's when this
 *     message plainly carries it on (carriedPlan) — any other earlier plan
 *     may belong to a task the user has moved on from;
 *   - a blocked step, a question card (ask_user or a confirm gate) or a
 *     pick-one picture grid means the turn is waiting on the user;
 *   - a turn whose last tool call failed is reporting the failure;
 *   - at most one nudge of each kind per turn (planNudger): "finish the plan"
 *     and "mark the pick step waiting".
 */

import type { ToolContext } from '../maestro.types';
import { maestroPlanOf, type MaestroPlan } from './maestro-plan';

/** The per-turn state this check reads (see `ToolContext.turn`). */
export type PlanTurnState = Pick<
  NonNullable<ToolContext['turn']>,
  'plan' | 'awaitingUser' | 'lastToolFailed' | 'pickShown' | 'priorPlan'
>;

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * True when a tool result leaves the turn waiting on the user: a question
 * card (ask_user, or a confirm gate — both `kind: 'question'`), or a picture
 * grid the user picks from (`selectable`) with at least one picture in it.
 */
export function isAwaitingUserResult(data: unknown): boolean {
  if (!isRecord(data)) return false;
  return data.kind === 'question' || isPickGridResult(data);
}

/** True when a tool result is a picture grid the user picks from. */
export function isPickGridResult(data: unknown): boolean {
  if (!isRecord(data)) return false;
  if (data.selectable !== true || data.ok === false) return false;
  switch (data.kind) {
    case 'generated_image':
      return data.ok === true;
    case 'generated_images':
      return (
        Array.isArray(data.items) &&
        data.items.some((i) => isRecord(i) && i.ok === true)
      );
    case 'media':
      return Array.isArray(data.items) && data.items.length > 0;
    default:
      return false;
  }
}

/** True when a tool result reports a failure the model should relay. */
function isFailedResult(data: unknown): boolean {
  if (!isRecord(data)) return false;
  // A call the server turned away (wrong tool for the moment) is a redirect
  // the model acts on, not a failure it has to report.
  if (data.refused === true) return false;
  if (data.ok === false) return true;
  // A batch where every picture failed is a failure too.
  return (
    data.kind === 'generated_images' &&
    Array.isArray(data.items) &&
    data.items.length > 0 &&
    data.items.every((i) => isRecord(i) && i.ok !== true)
  );
}

/**
 * Note one tool outcome on the turn. Called by `runTool` for every call on
 * both runtimes, before the result goes back to the model.
 */
export function recordToolOutcome(
  ctx: ToolContext,
  tool: string,
  data: unknown,
  isError: boolean,
): void {
  // Only a turn that keeps state is checked; the approval path and tests
  // that pass a bare context are left untouched.
  const turn = ctx.turn;
  if (!turn) return;
  turn.lastToolFailed = isError || isFailedResult(data);
  if (isError) return;
  const plan = maestroPlanOf(tool, data);
  if (plan) turn.plan = plan;
  if (isAwaitingUserResult(data)) turn.awaitingUser = true;
  if (isPickGridResult(data)) turn.pickShown = true;
}

/** True when a plan still has work in it (any step not done or skipped). */
function hasWorkLeft(plan: MaestroPlan | undefined): boolean {
  return Boolean(
    plan?.steps.some((s) => s.status !== 'done' && s.status !== 'skipped'),
  );
}

/**
 * True while a long task runs: the plan THIS turn drew still has work in it.
 * A picture made then is for that task, so the user picks it from 2-3
 * options (see image-generation.tools.ts) — a small model otherwise made one
 * picture and posted it without ever showing a choice.
 *
 * Only this turn's plan counts, never the one an earlier reply left: the user
 * may have moved on ("now make an image of a cat"), and that picture must
 * not cost 2-3 images or show a pick grid. A turn that carries an old task on
 * ticks its plan with update_plan, which is what turns this on.
 */
export function isLongTaskRunning(turn: PlanTurnState | undefined): boolean {
  return hasWorkLeft(turn?.plan);
}

/**
 * True while a task may still be open: this turn's plan, or — when this
 * turn drew none — the one this message carries on (carriedPlan), has work
 * in it.
 *
 * Wider than isLongTaskRunning, for ONE rule only: generate_image asks the
 * model to make a post's picture as 2-3 options. Live, Haiku carried a post
 * on without ticking its plan and posted a single unpicked picture. Because
 * the user may have moved on ("make an image of a cat"), that rule has an
 * explicit way past it (`standalone`), so an unrelated picture costs one
 * image and shows no pick grid.
 */
export function isTaskOpen(turn: PlanTurnState | undefined): boolean {
  if (!turn) return false;
  return turn.plan ? hasWorkLeft(turn.plan) : hasWorkLeft(turn.priorPlan);
}

/**
 * The plan the last reply left, when the user's message carries it on: it
 * answers that reply's question card, or picks a picture Maestro made. Its
 * blocked step was waiting for exactly this message, so it is under way
 * again. Null for any other message — "make an image of a cat" at a pick
 * grid is a new request, and live it was turned away as "you're in the
 * middle of your post".
 */
export function carriedPlan(
  plan: MaestroPlan | null | undefined,
  reply: { asked: boolean; picked: boolean },
): MaestroPlan | null {
  if (!plan || !(reply.asked || reply.picked) || !hasWorkLeft(plan)) {
    return null;
  }
  return {
    ...plan,
    steps: plan.steps.map((s) =>
      s.status === 'blocked' ? { ...s, status: 'active' as const } : s,
    ),
  };
}

const UNFINISHED = new Set(['pending', 'active']);

/** The steps still to do, or [] when the plan is finished or waiting. */
function remainingSteps(plan: MaestroPlan): MaestroPlan['steps'] {
  if (plan.steps.some((s) => s.status === 'blocked')) return [];
  return plan.steps.filter((s) => UNFINISHED.has(s.status));
}

/**
 * Why the model must not stop yet, as the text it is sent back with — or
 * null when stopping is right. Pure: the runtime decides whether a nudge is
 * still allowed this turn.
 */
export function planContinuationReason(
  turn: PlanTurnState | undefined,
): string | null {
  const plan = turn?.plan ?? turn?.priorPlan;
  if (!turn || !plan || turn.lastToolFailed) return null;
  if (turn.awaitingUser) return checkpointReason(turn);
  const left = remainingSteps(plan);
  if (left.length === 0) return null;
  const names = left.map((s) => `"${s.label}"`).join(', ');
  return (
    `Your plan is not finished: ${names} ${left.length === 1 ? 'is' : 'are'} not done, and nothing is waiting on the user. ` +
    'Do not stop and do not ask about it in prose. Carry out the remaining steps now with your tools, ticking each one with update_plan as it starts and finishes. ' +
    'If a step is in fact already done, just tick it with update_plan and add nothing to your reply. ' +
    'For a post, write the caption and hashtags and call compose_post to save the draft with the chosen media (never schedule or publish unless the user asked); the post card has Edit, so offer tweaks only in the __FOLLOWUPS__ line. ' +
    "If a step truly needs the user's choice, show the options (selectable images or ask_user), mark that step blocked with a note and end your turn. " +
    'If a step cannot be done (a tool failed, something only the user has is missing), do not retry a failed tool: mark that step blocked with a note saying why, tell the user in one line, and end. ' +
    'If the user changed or cancelled the task, mark the remaining steps skipped with update_plan and answer what they asked. ' +
    'This message is from the system, not the user: do not answer it, greet, or mention it.'
  );
}

/**
 * The stop check for one turn: the text to send the model back with, or null
 * to let it end. Each kind of nudge is given once, so a turn is sent back at
 * most twice and can never loop. Two kinds, not one: live, a turn sent back
 * to finish then showed its pick grid and ended with the card still "under
 * way", its only nudge spent.
 */
export function planNudger(): (
  turn: PlanTurnState | undefined,
) => string | null {
  const given = new Set<'finish' | 'checkpoint'>();
  return (turn) => {
    const kind = turn?.awaitingUser ? 'checkpoint' : 'finish';
    if (given.has(kind)) return null;
    const reason = planContinuationReason(turn);
    if (reason) given.add(kind);
    return reason;
  };
}

/**
 * A picture grid ended the turn, but the plan does not say it is waiting:
 * the card would show the task under way while it waits on the user. Sent
 * back once to mark the step blocked — nothing else. A question card
 * (ask_user) is left alone: it carries its own "waiting" state.
 */
function checkpointReason(turn: PlanTurnState): string | null {
  if (!turn.pickShown || !turn.plan) return null;
  if (turn.plan.steps.some((s) => s.status === 'blocked')) return null;
  const left = turn.plan.steps.filter((s) => UNFINISHED.has(s.status));
  if (left.length === 0) return null;
  const pick =
    left.find((s) => /pick|choose|select|image|photo|picture/i.test(s.label)) ??
    left[0];
  return (
    'You showed pictures for the user to pick from, but your plan does not say it is waiting. ' +
    `Call update_plan now with the whole plan: "${pick.label}" blocked with the note "Waiting for your pick", every step before it done. ` +
    'Call no other tool and write no text, then end your turn. ' +
    'This message is from the system, not the user: do not mention it.'
  );
}

/**
 * Once a long task's turn is waiting on the user — a question card or a pick
 * grid — only update_plan may still run (to mark the step blocked). Live, a
 * small model asked "simple or branded?" and then made the picture anyway in
 * the same turn, or showed a pick grid and posted a picture itself: either
 * way the user never chose. The refusal reads as a result the model acts on
 * ("end your turn now"), not an error it reports.
 *
 * Only while a long task runs: elsewhere a card still ends the turn by the
 * prompt alone, exactly as before.
 */
export function checkpointRefusal(
  turn: PlanTurnState | undefined,
  tool: string,
): { ok: false; refused: true; message: string } | null {
  if (!turn?.awaitingUser || tool === 'update_plan') return null;
  if (!isLongTaskRunning(turn)) return null;
  return {
    ok: false,
    refused: true,
    message: turn.pickShown
      ? 'Not run: the user has not picked a picture yet. Mark the pick step blocked with update_plan ("Waiting for your pick") if you have not, then end your turn with one short line. Their pick comes back as their next message.'
      : 'Not run: you asked the user a question this turn. Do not answer it yourself or carry on without them: end your turn now. Their answer comes back as their next message.',
  };
}

/** Carried by a draft saved inside a long task (withFinishInstruction). */
export const FINISH_INSTRUCTION =
  'The chat shows this draft as a card with Edit. Tick this step done with update_plan and carry on with any step left. When none is left, end with one short statement: do not repeat the caption, and do not ask a question or offer changes in your text ("Want me to adjust the tone?") — put those in the __FOLLOWUPS__ line.';

/**
 * Say, in a saved draft's own result, how a long task ends. The same reason
 * as PICK_INSTRUCTION: live, Haiku read the rule in the prompt and still
 * closed on "Want me to adjust the tone?". Outside a long task, and for
 * anything but a saved draft, the result is returned as it came.
 */
export function withFinishInstruction<T>(
  turn: PlanTurnState | undefined,
  data: T,
): T {
  if (!isRecord(data) || !isTaskOpen(turn)) return data;
  // compose_post wraps its result to carry the post's reference (references.ts).
  const post = data.kind === 'refs' ? data.data : data;
  if (!isRecord(post) || post.kind !== 'post' || post.ok !== true) return data;
  if (post.action !== 'drafted') return data;
  return { ...data, instruction: FINISH_INSTRUCTION };
}
