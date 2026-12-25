import { z } from 'zod';
import type { AgentToolDefinition } from '../maestro.types';
import { READ, type ToolPolicy } from './tool-policy';

/**
 * update_plan: a live checklist for a long, multi-step task ("make me an
 * Instagram post", "plan my week").
 *
 * Modelled on the agent plans that already work: Claude Code's todo list and
 * Codex's `update_plan` both send the WHOLE list on every call (no deltas to
 * merge, so a dropped event cannot leave the card wrong) and keep at most one
 * step in progress. `blocked` is ours: a step waiting on the user's choice at
 * a checkpoint (which image, which caption), so the card can say so while the
 * turn has ended and the agent waits.
 *
 * Render-only: nothing is read or written. The chat draws `plan`; the last
 * snapshot of a turn is stored on the reply as `maestroPlan`, and replayed to
 * later turns as a history note so the agent can pick the task back up.
 *
 * Hand-rolled validation (product-specific): the shape is our own card
 * contract with the frontend. Checked in the handler, not by the Zod schema,
 * so a bad call comes back as `ok: false` with a message the model can act on
 * on both runtimes (the SDK's own schema check would answer with a generic
 * validation error instead).
 */

export const PLAN_STEP_STATUSES = [
  'pending',
  'active',
  'done',
  'skipped',
  'blocked',
] as const;
export type PlanStepStatus = (typeof PLAN_STEP_STATUSES)[number];

export const PLAN_MIN_STEPS = 1;
export const PLAN_MAX_STEPS = 10;
export const PLAN_MAX_TITLE = 80;
export const PLAN_MAX_STEP_ID = 40;
export const PLAN_MAX_STEP_LABEL = 80;
export const PLAN_MAX_STEP_NOTE = 140;

export interface MaestroPlanStep {
  id: string;
  label: string;
  status: PlanStepStatus;
  note?: string;
}

/** The plan as the chat draws it (and `maestroPlan` stores it). */
export interface MaestroPlan {
  title?: string;
  steps: MaestroPlanStep[];
}

export type UpdatePlanResult =
  | { kind: 'plan'; ok: true; plan: MaestroPlan }
  | { kind: 'plan'; ok: false; message: string };

const POLICY: ToolPolicy = READ;

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function text(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * The plan to draw from the model's arguments, or why it cannot be drawn.
 * Also the reader for a stored or streamed plan: only what passes is kept.
 */
export function validatePlan(
  args: unknown,
): { ok: true; plan: MaestroPlan } | { ok: false; message: string } {
  if (!isRecord(args)) return { ok: false, message: 'Send { steps: [...] }.' };

  const fail = (message: string) => ({ ok: false as const, message });

  let title: string | undefined;
  if (args.title !== undefined && args.title !== null) {
    if (typeof args.title !== 'string') return fail('title must be text.');
    const t = args.title.trim();
    if (t.length > PLAN_MAX_TITLE) {
      return fail(`title is at most ${PLAN_MAX_TITLE} characters.`);
    }
    if (t) title = t;
  }

  const raw = args.steps;
  if (!Array.isArray(raw) || raw.length < PLAN_MIN_STEPS) {
    return fail(
      `steps must list the whole plan: ${PLAN_MIN_STEPS} to ${PLAN_MAX_STEPS} steps, every call.`,
    );
  }
  if (raw.length > PLAN_MAX_STEPS) {
    return fail(
      `A plan has at most ${PLAN_MAX_STEPS} steps; merge some (aim for 3-7).`,
    );
  }

  const steps: MaestroPlanStep[] = [];
  const ids = new Set<string>();
  for (const [i, item] of raw.entries()) {
    const n = i + 1;
    if (!isRecord(item)) return fail(`Step ${n} must be an object.`);
    const id = text(item.id);
    if (!id) return fail(`Step ${n} needs an id.`);
    if (id.length > PLAN_MAX_STEP_ID) {
      return fail(`Step ${n}: id is at most ${PLAN_MAX_STEP_ID} characters.`);
    }
    if (ids.has(id)) {
      return fail(`Step ids must be unique; "${id}" is used twice.`);
    }
    ids.add(id);
    const label = text(item.label);
    if (!label) return fail(`Step ${n} needs a label.`);
    if (label.length > PLAN_MAX_STEP_LABEL) {
      return fail(
        `Step ${n}: label is at most ${PLAN_MAX_STEP_LABEL} characters.`,
      );
    }
    if (
      !(PLAN_STEP_STATUSES as readonly string[]).includes(item.status as string)
    ) {
      return fail(
        `Step ${n}: status is one of ${PLAN_STEP_STATUSES.join(', ')}.`,
      );
    }
    const status = item.status as PlanStepStatus;
    let note: string | undefined;
    if (item.note !== undefined && item.note !== null) {
      if (typeof item.note !== 'string') {
        return fail(`Step ${n}: note must be text.`);
      }
      const t = item.note.trim();
      if (t.length > PLAN_MAX_STEP_NOTE) {
        return fail(
          `Step ${n}: note is at most ${PLAN_MAX_STEP_NOTE} characters.`,
        );
      }
      if (t) note = t;
    }
    steps.push({ id, label, status, ...(note ? { note } : {}) });
  }

  const active = steps.filter((s) => s.status === 'active');
  if (active.length > 1) {
    return fail(
      `Only one step may be active at a time; ${active.length} are (${active
        .map((s) => s.id)
        .join(', ')}). Mark the others pending or done.`,
    );
  }

  return { ok: true, plan: { ...(title ? { title } : {}), steps } };
}

export function createPlanTools(): AgentToolDefinition[] {
  return [
    {
      name: 'update_plan',
      description:
        'Show the user a live checklist for a long, multi-step task (3 or more steps: "make me an Instagram post", "plan my week", "a carousel for my launch"). ' +
        'Send the FULL plan on every call — every step, with its current status — not just the change. ' +
        'Call it first with the steps, then again as each step starts (active) and finishes (done). At most ONE step is active at a time. ' +
        "Mark a step blocked, with a note such as 'Waiting for your pick', when it waits for the user's choice, then end your turn. " +
        'Never for a short task (one question, one action). The chat draws the checklist — do not repeat it in your reply.',
      inputSchema: {
        title: z
          .string()
          .optional()
          .describe(
            `Short name for the task, at most ${PLAN_MAX_TITLE} characters, e.g. "Instagram post for the Eid sale".`,
          ),
        steps: z
          .array(
            z.object({
              id: z
                .string()
                .describe(
                  `Stable id (at most ${PLAN_MAX_STEP_ID} characters), the same on every call, e.g. "image".`,
                ),
              label: z
                .string()
                .describe(
                  `What the step does, at most ${PLAN_MAX_STEP_LABEL} characters, e.g. "Pick an image".`,
                ),
              status: z
                .enum(PLAN_STEP_STATUSES)
                .describe(
                  'pending (not started), active (doing it now; only one), done, skipped (no longer needed), blocked (waiting for the user).',
                ),
              note: z
                .string()
                .optional()
                .describe(
                  `Optional short note, at most ${PLAN_MAX_STEP_NOTE} characters: why it is blocked or skipped, or what was chosen.`,
                ),
            }),
          )
          .describe(
            `The whole plan, in order: ${PLAN_MIN_STEPS} to ${PLAN_MAX_STEPS} steps (aim for 3-7).`,
          ),
      },
      policy: POLICY,
      handler: (args): Promise<UpdatePlanResult> => {
        const checked = validatePlan(args);
        return Promise.resolve(
          checked.ok
            ? { kind: 'plan', ok: true, plan: checked.plan }
            : { kind: 'plan', ok: false, message: checked.message },
        );
      },
    },
  ];
}
