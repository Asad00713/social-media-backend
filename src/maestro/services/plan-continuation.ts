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
 *   - only a plan drawn THIS turn counts (a plan replayed from an earlier turn
 *     may belong to a task the user has moved on from);
 *   - a blocked step, a question card (ask_user or a confirm gate) or a
 *     pick-one picture grid means the turn is waiting on the user;
 *   - a turn whose last tool call failed is reporting the failure;
 *   - at most one nudge per turn, counted by the runtime.
 */

import type { ToolContext } from '../maestro.types';
import { maestroPlanOf, type MaestroPlan } from './maestro-plan';

/** The per-turn state this check reads (see `ToolContext.turn`). */
export type PlanTurnState = Pick<
  NonNullable<ToolContext['turn']>,
  'plan' | 'awaitingUser' | 'lastToolFailed'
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
  if (data.kind === 'question') return true;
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
  if (!turn?.plan || turn.awaitingUser || turn.lastToolFailed) return null;
  const left = remainingSteps(turn.plan);
  if (left.length === 0) return null;
  const names = left.map((s) => `"${s.label}"`).join(', ');
  return (
    `Your plan is not finished: ${names} ${left.length === 1 ? 'is' : 'are'} not done, and nothing is waiting on the user. ` +
    'Do not stop and do not ask about it in prose. Carry out the remaining steps now with your tools, ticking each one with update_plan as it starts and finishes. ' +
    'For a post, write the caption and hashtags and call compose_post to save the draft with the chosen media (never schedule or publish unless the user asked); the post card has Edit, so offer tweaks only in the __FOLLOWUPS__ line. ' +
    "If a step truly needs the user's choice, show the options (selectable images or ask_user), mark that step blocked with a note and end your turn. " +
    'If a step cannot be done (a tool failed, something only the user has is missing), do not retry a failed tool: mark that step blocked with a note saying why, tell the user in one line, and end. ' +
    'If the user changed or cancelled the task, mark the remaining steps skipped with update_plan and answer what they asked. ' +
    'This message is from the system, not the user: do not mention it.'
  );
}
