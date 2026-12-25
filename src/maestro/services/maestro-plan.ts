/**
 * The update_plan checklist a Maestro reply keeps, and how a later turn (and
 * a chat bridge) sees it.
 *
 * Stored on the assistant message as `maestroPlan`: the LAST successful
 * snapshot of the turn (every call carries the whole plan, so the last one is
 * the plan as the turn left it). Re-read through the tool's own validator, so
 * nothing else on the payload is stored.
 *
 * Replayed to later turns as a short history note — the way Manus keeps its
 * todo.md in the model's recent attention — so after a checkpoint ("Waiting
 * for your pick") the agent can tick the blocked step and carry on instead of
 * starting the task over.
 */

import {
  validatePlan,
  type MaestroPlan,
  type MaestroPlanStep,
} from '../tools/plan.tools';

export type { MaestroPlan, MaestroPlanStep };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The plan to store for one tool result, or null when it is not a drawn plan. */
export function maestroPlanOf(
  tool: string | undefined,
  data: unknown,
): MaestroPlan | null {
  if (tool !== 'update_plan' || !isRecord(data)) return null;
  if (data.kind !== 'plan' || data.ok !== true) return null;
  const checked = validatePlan(data.plan);
  return checked.ok ? checked.plan : null;
}

/** The plan a stored message carries, or null (old rows, bad data). */
export function storedPlanOf(metadata: unknown): MaestroPlan | null {
  if (!isRecord(metadata) || metadata.maestroPlan === undefined) return null;
  const checked = validatePlan(metadata.maestroPlan);
  return checked.ok ? checked.plan : null;
}

/** The mark a step gets in a text checklist: ✓ done, → under way, ○ not yet. */
function markOf(step: MaestroPlanStep): string {
  switch (step.status) {
    case 'done':
    case 'skipped':
      return '✓';
    case 'active':
    case 'blocked':
      return '→';
    default:
      return '○';
  }
}

/** One step as a checklist line, without its mark. */
function lineOf(step: MaestroPlanStep): string {
  const extra =
    step.status === 'skipped'
      ? ` (skipped${step.note ? `: ${step.note}` : ''})`
      : step.note && (step.status === 'blocked' || step.status === 'active')
        ? ` — ${step.note}`
        : '';
  return `${step.label}${extra}`;
}

/**
 * The plan as plain text, for a chat bridge (Telegram/WhatsApp) that cannot
 * draw the card: the title, then one line per step.
 */
export function planChecklistText(plan: MaestroPlan): string {
  const lines = plan.steps.map((s) => `${markOf(s)} ${lineOf(s)}`);
  return [plan.title, ...lines].filter(Boolean).join('\n');
}

/**
 * The note a past reply's plan adds to the replayed transcript: where the
 * task stood, by step id and status, and how to continue it.
 */
export function planHistoryNote(plan: MaestroPlan): string {
  const steps = plan.steps
    .map(
      (s) =>
        `${s.id} "${s.label}" ${s.status}` + (s.note ? ` (${s.note})` : ''),
    )
    .join('; ');
  const title = plan.title ? `"${plan.title}" — ` : '';
  return `[Plan as this reply left it: ${title}${steps}. If the user's next message continues this task, keep these step ids and call update_plan with the whole plan as you tick steps; if it is a new request, leave this plan.]`;
}
