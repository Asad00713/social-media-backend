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

/**
 * Longest preview kept for an oversized string, in CODE POINTS.
 *
 * Code points rather than bytes so the cut never lands inside a character;
 * {@link byteLimited} then holds the result under {@link PREVIEW_MAX_BYTES}
 * for a script where each character costs several bytes.
 */
export const PREVIEW_MAX_CHARS = 400;

/** Hard byte ceiling on a preview, whatever the script. */
export const PREVIEW_MAX_BYTES = 512;

/**
 * Trim a string to {@link PREVIEW_MAX_BYTES}, never splitting a character.
 *
 * Drops whole code points from the end until it fits, so the result is always
 * valid UTF-8 — no U+FFFD, which is what a plain byte `subarray` produces.
 */
function byteLimited(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= PREVIEW_MAX_BYTES) return text;
  const chars = [...text];
  while (
    chars.length > 0 &&
    Buffer.byteLength(chars.join(''), 'utf8') > PREVIEW_MAX_BYTES
  ) {
    chars.pop();
  }
  return chars.join('');
}

/** What a truncated field is replaced by, so a reader knows it was cut. */
export interface Truncated {
  truncated: true;
  /**
   * Serialised size of the value that was dropped, or 0 when it could not be
   * measured. Read it together with `reason`: 0 alone is ambiguous.
   */
  bytes: number;
  /** The first part of it, when the value was a string. */
  preview?: string;
  /**
   * Why it was cut. Present only for the cases a reader would otherwise
   * misread; absent means the plain one — it was over the field cap.
   */
  reason?: 'unserialisable' | 'trace-cap';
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
  if (!sized) {
    // Circular, a BigInt, a function. Flagged rather than reported as an
    // oversized payload: nothing was dropped for SIZE here, and an operator
    // reading `bytes: 0` with no reason would conclude the field was empty.
    return {
      truncated: true,
      bytes: 0,
      reason: 'unserialisable',
    } satisfies Truncated;
  }
  if (sized.bytes <= STEP_FIELD_MAX_BYTES) return value;
  const marker: Truncated = { truncated: true, bytes: sized.bytes };
  // A long string is the common case (a tool returning text), and its first
  // few hundred characters are usually the whole answer to "what happened".
  //
  // ⚠ Sliced from the VALUE, not from `sized.json`. Slicing the JSON leaves
  // the opening quote and any `\n` escapes in the preview, and a byte cut
  // through a multi-byte character yields U+FFFD — `'é'.repeat(5000)` came
  // back starting with a stray `"` and ending in a replacement char.
  //
  // Cut by CODE POINT, so a surrogate pair is never split either, then
  // trimmed to the byte budget. Preview length is advisory, not a guard: the
  // real bound is the field cap above.
  if (typeof value === 'string') {
    marker.preview = byteLimited(
      [...value].slice(0, PREVIEW_MAX_CHARS).join(''),
    );
  }
  return marker;
}

/** Marks a payload the trace cap could not afford to keep. */
function dropped(value: unknown): Truncated {
  // The real size, so `bytes: 0` never falsely claims "nothing was here", and
  // the reason, so this is not confused with a field over the per-field cap.
  return {
    truncated: true,
    bytes: sizeOf(value)?.bytes ?? 0,
    reason: 'trace-cap',
  };
}

/**
 * Cap a whole trace's steps.
 *
 * Fields are capped first. Then budget is spent in TWO passes, coarsest last:
 *
 * 1. **`args` for every step.** They are small (a status, a channel id, a
 *    query) and they are what identifies a call, so they are bought for the
 *    whole array before any output is considered. 40 steps of real args cost
 *    ~470 bytes of the 64 KB budget — trading them away for one step's output
 *    is never the right exchange, and the first cut did exactly that for 25 of
 *    40 steps.
 * 2. **`output` from the front.** These are the large field, so they are
 *    bought one at a time while the array still fits. Front-first because a
 *    turn is usually diagnosed from where it started going wrong.
 *
 * ⚠ Measured against the serialised ARRAY on each step, never a running sum
 * of independently-measured elements. The array's own punctuation is part of
 * its size, so a running sum undercounts — by ~2 KB over 40 steps, which is
 * how this first shipped and what its test caught.
 */
export function capSteps(steps: TraceStep[]): TraceStep[] {
  const capped: TraceStep[] = steps.map((step) => ({
    ...step,
    args: capField(step.args),
    ...(step.output !== undefined ? { output: capField(step.output) } : {}),
  }));

  /** Identity only: what the step was, with neither payload. */
  const bare = (step: TraceStep): TraceStep => ({
    seq: step.seq,
    name: step.name,
    args: dropped(step.args),
    ok: step.ok,
    durationMs: step.durationMs,
    ...(step.output !== undefined ? { output: dropped(step.output) } : {}),
    ...(step.error !== undefined ? { error: step.error } : {}),
  });

  // The FLOOR: every step bare. What the array costs when nothing is affordable.
  const out = capped.map(bare);
  if (overCap(out)) {
    // Even the identities do not fit — thousands of steps. Nothing left to
    // trade, and an operator is better served by a truthful list of what ran,
    // over cap, than by a short one that reads as a turn which stopped
    // calling tools.
    return out;
  }

  // Pass 1 — every step's args, all or nothing. If the whole set does not fit
  // then no individual step's args are worth the space either.
  const withArgs = out.map((step, i) => ({ ...step, args: capped[i].args }));
  if (!overCap(withArgs)) {
    for (let i = 0; i < out.length; i++) out[i] = withArgs[i];
  }

  // Pass 2 — outputs, front first, one at a time.
  for (let i = 0; i < out.length; i++) {
    if (capped[i].output === undefined) continue;
    const without = out[i];
    out[i] = { ...out[i], output: capped[i].output };
    if (overCap(out)) {
      // This output does not fit. Put it back and stop: continuing would spend
      // the remaining budget on LATER steps, the wrong end of the turn.
      out[i] = without;
      break;
    }
  }
  return out;
}

/**
 * Whether the array exceeds the trace cap.
 *
 * ⚠ An unserialisable array counts as OVER, not as zero. This is a size
 * guard, so the unmeasurable case must fail CLOSED — `?? 0` would have made
 * an unmeasurable trace look free, which is the shape of the `error_logs`
 * blowup this whole file exists to avoid.
 *
 * Exported only so that rule can be tested. `capSteps` sanitises every field
 * through `capField` first, so the unmeasurable branch is unreachable from
 * the outside today — which is exactly why it needs a direct test: a
 * mutation flipping it to fail OPEN otherwise survives the whole suite.
 */
export function overCap(steps: TraceStep[]): boolean {
  const sized = sizeOf(steps);
  return sized === null || sized.bytes > TRACE_MAX_BYTES;
}
