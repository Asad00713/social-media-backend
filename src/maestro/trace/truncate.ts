import type { TraceStep } from '../../drizzle/schema/maestro-turn-traces.schema';

/**
 * Largest serialised size kept for one `args` or one `output`.
 *
 * 4 KB is roughly two screens of JSON — enough to see which channel was
 * targeted, which query was searched, which post was drafted. It is not
 * enough for a media search's item list, and deliberately so: the trace
 * answers what the agent did, not what it received.
 */
export const STEP_FIELD_MAX_BYTES = 4 * 1024;

/**
 * Largest serialised size kept for a whole trace's `steps` array.
 *
 * The per-field cap alone does not bound a trace: `maxTurns: 8` with parallel
 * tool calls can produce many steps, and 8 × 2 × 4 KB already exceeds what a
 * row should carry. Once this is reached, later steps keep their identity
 * (seq, name, ok, durationMs) and lose their payloads — the shape of the turn
 * survives even when its detail does not.
 *
 * ⚠ These caps are the design, not a follow-up. An uncapped trace row is
 * exactly how `error_logs` reached 738 MB across 2.1M rows.
 */
export const TRACE_MAX_BYTES = 64 * 1024;

/** What a truncated field is replaced by, so a reader knows it was cut. */
export interface Truncated {
  truncated: true;
  /** Serialised size of the value that was dropped. */
  bytes: number;
  /** The first part of it, when the value was a string. */
  preview?: string;
}

/**
 * Serialised byte length of a value, or null when it cannot be serialised.
 *
 * A tool's args come from the model and its output from our own tools, so
 * neither is guaranteed to be JSON-safe: a circular structure or a `BigInt`
 * makes `JSON.stringify` throw. Returning null lets the caller drop the field
 * rather than fail the trace — and through it, in the worst case, the turn.
 */
function sizeOf(value: unknown): { bytes: number; json: string } | null {
  try {
    const json = JSON.stringify(value);
    // `undefined`, a function, or a symbol stringifies to undefined.
    if (json === undefined) return null;
    return { bytes: Buffer.byteLength(json, 'utf8'), json };
  } catch {
    return null;
  }
}

/**
 * Cap one `args`/`output` value.
 *
 * Returns the value unchanged when it fits, a `Truncated` marker when it does
 * not, and `undefined` when it could not be serialised at all.
 */
export function capField(value: unknown): unknown {
  if (value === undefined || value === null) return value;
  const sized = sizeOf(value);
  if (!sized) return { truncated: true, bytes: 0 } satisfies Truncated;
  if (sized.bytes <= STEP_FIELD_MAX_BYTES) return value;
  const marker: Truncated = { truncated: true, bytes: sized.bytes };
  // A long string is the common case (a tool returning text), and its first
  // few hundred characters are usually the whole answer to "what happened".
  // `slice` on the JSON, not the value, so the preview is bounded in bytes
  // for a multi-byte string too.
  if (typeof value === 'string') {
    marker.preview = Buffer.from(sized.json, 'utf8')
      .subarray(0, 512)
      .toString('utf8');
  }
  return marker;
}

/**
 * Cap a whole trace's steps.
 *
 * Fields are capped first. Then every step is STRIPPED to its identity, and
 * payloads are bought back from the front while the whole array still fits
 * under {@link TRACE_MAX_BYTES}.
 *
 * Order matters: the EARLY steps are the ones worth keeping, because a turn is
 * usually diagnosed from where it started going wrong.
 *
 * ⚠ Measured against the serialised ARRAY on each step, not a running sum of
 * independently-measured elements. The array's own punctuation is part of its
 * size, so a running sum undercounts — by ~2 KB over 40 steps, which is how
 * this first shipped and what its test caught.
 */
export function capSteps(steps: TraceStep[]): TraceStep[] {
  /** The step with its payloads removed but its identity intact. */
  const strip = (step: TraceStep): TraceStep => ({
    seq: step.seq,
    name: step.name,
    args: { truncated: true, bytes: 0 } satisfies Truncated,
    ok: step.ok,
    durationMs: step.durationMs,
    ...(step.error !== undefined ? { error: step.error } : {}),
  });

  const capped: TraceStep[] = steps.map((step) => ({
    ...step,
    args: capField(step.args),
    ...(step.output !== undefined ? { output: capField(step.output) } : {}),
  }));

  // The FLOOR: every step stripped. This is what the array costs even when no
  // payload can be afforded.
  const out = capped.map(strip);
  if ((sizeOf(out)?.bytes ?? 0) > TRACE_MAX_BYTES) {
    // Even the identities do not fit — thousands of steps. There is nothing
    // left to trade away, and an operator is better served by a truthful list
    // of what ran, over cap, than by a short one that reads as a turn which
    // stopped calling tools.
    return out;
  }

  for (let i = 0; i < out.length; i++) {
    const stripped = out[i];
    out[i] = capped[i];
    if ((sizeOf(out)?.bytes ?? 0) > TRACE_MAX_BYTES) {
      // This step's payload does not fit. Put it back and stop: continuing
      // would spend the remaining budget on LATER steps, which is exactly the
      // wrong end of the turn.
      out[i] = stripped;
      break;
    }
  }
  return out;
}
