import {
  capField,
  capSteps,
  STEP_FIELD_MAX_BYTES,
  TRACE_MAX_BYTES,
} from './truncate';
import type { TraceStep } from '../../drizzle/schema/maestro-turn-traces.schema';

function step(over: Partial<TraceStep> = {}): TraceStep {
  return {
    seq: 1,
    name: 'list_posts',
    args: { status: 'draft' },
    ok: true,
    durationMs: 12,
    output: 'ok',
    ...over,
  };
}

/** Serialised size of a value, the way the cap measures it. */
function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
}

describe('capField', () => {
  it('leaves a value that fits exactly as it was', () => {
    const args = { status: 'draft', limit: 10 };
    expect(capField(args)).toBe(args);
  });

  it('keeps null and undefined, rather than turning them into markers', () => {
    // A tool with no arguments is normal, and a trace reading
    // `args: {truncated}` for it would be a lie about what was sent.
    expect(capField(null)).toBeNull();
    expect(capField(undefined)).toBeUndefined();
  });

  it('replaces an oversized value with a marker carrying its real size', () => {
    const big = 'x'.repeat(STEP_FIELD_MAX_BYTES + 500);
    const capped = capField(big) as { truncated: boolean; bytes: number };
    expect(capped.truncated).toBe(true);
    // The size recorded is the size of what was DROPPED, so an operator can
    // tell a 5 KB payload from a 5 MB one without having kept either.
    expect(capped.bytes).toBe(bytes(big));
    expect(bytes(capped)).toBeLessThan(STEP_FIELD_MAX_BYTES);
  });

  it('keeps a readable preview when the oversized value was a string', () => {
    const big = `THE ANSWER IS 42. ${'x'.repeat(STEP_FIELD_MAX_BYTES)}`;
    const capped = capField(big) as { preview?: string };
    expect(capped.preview).toContain('THE ANSWER IS 42.');
    // Bounded, not the whole thing.
    expect(Buffer.byteLength(capped.preview ?? '', 'utf8')).toBeLessThanOrEqual(
      512,
    );
  });

  it('does not invent a preview for an oversized object', () => {
    // A JSON prefix cut at an arbitrary byte is not readable, so there is
    // nothing honest to show.
    const capped = capField({
      items: Array(2000).fill({ url: 'x'.repeat(50) }),
    }) as {
      preview?: string;
    };
    expect(capped.preview).toBeUndefined();
  });

  it('survives a value that cannot be serialised at all', () => {
    // Tool args come from the model and outputs from our own tools, so neither
    // is guaranteed JSON-safe. A throw here would take down the trace, and
    // through it — in the worst case — the turn.
    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;
    const capped = capField(circular) as { truncated: boolean };
    expect(capped.truncated).toBe(true);
    expect(() => JSON.stringify(capped)).not.toThrow();
  });
});

describe('capSteps', () => {
  it('leaves a small trace untouched, field for field', () => {
    const steps = [step({ seq: 1 }), step({ seq: 2, name: 'list_channels' })];
    const capped = capSteps(steps);
    expect(capped).toEqual(steps);
  });

  it('caps an oversized field inside a step it otherwise keeps', () => {
    const capped = capSteps([
      step({ output: 'y'.repeat(STEP_FIELD_MAX_BYTES + 100) }),
    ]);
    expect(capped[0].name).toBe('list_posts');
    expect(capped[0].args).toEqual({ status: 'draft' });
    expect(capped[0].output).toMatchObject({ truncated: true });
  });

  it('holds the whole trace under the cap when every step is large', () => {
    // Per-field capping alone does not bound a trace: many steps each just
    // under the field cap still add up past what a row should carry.
    const many = Array.from({ length: 40 }, (_, i) =>
      step({
        seq: i + 1,
        args: { blob: 'a'.repeat(STEP_FIELD_MAX_BYTES - 100) },
        output: 'b'.repeat(STEP_FIELD_MAX_BYTES - 100),
      }),
    );
    const capped = capSteps(many);
    expect(bytes(capped)).toBeLessThanOrEqual(TRACE_MAX_BYTES);
  });

  it('keeps every step, and keeps them in order, even when it strips them', () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      step({ seq: i + 1, args: { blob: 'a'.repeat(3000) } }),
    );
    const capped = capSteps(many);
    // The SHAPE of the turn survives even where its detail does not: a trace
    // that silently dropped its last 30 steps would read as a turn that
    // stopped calling tools.
    expect(capped).toHaveLength(40);
    expect(capped.map((s) => s.seq)).toEqual(many.map((s) => s.seq));
    expect(capped.map((s) => s.name)).toEqual(many.map((s) => s.name));
  });

  it('spends its budget on the EARLIEST steps', () => {
    // A turn is diagnosed from where it started going wrong, so the first
    // steps are the ones worth paying for.
    const many = Array.from({ length: 40 }, (_, i) =>
      step({ seq: i + 1, args: { blob: 'a'.repeat(3000) } }),
    );
    const capped = capSteps(many);
    expect(capped[0].args).toEqual({ blob: 'a'.repeat(3000) });
    expect(capped[39].args).toMatchObject({ truncated: true });
  });

  it('keeps ok and durationMs on a stripped step', () => {
    // These are the fields an operator query aggregates; dropping them with
    // the payload would make the cap change what the trace MEANS.
    const many = Array.from({ length: 40 }, (_, i) =>
      step({
        seq: i + 1,
        ok: false,
        durationMs: 500 + i,
        args: { blob: 'a'.repeat(3000) },
      }),
    );
    const capped = capSteps(many);
    expect(capped[39].ok).toBe(false);
    expect(capped[39].durationMs).toBe(539);
  });

  it('keeps the error on a stripped step', () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      step({
        seq: i + 1,
        args: { blob: 'a'.repeat(3000) },
        error: 'no result — turn ended first',
      }),
    );
    const capped = capSteps(many);
    expect(capped[39].error).toBe('no result — turn ended first');
  });

  it('returns an empty array for a turn that called no tools', () => {
    expect(capSteps([])).toEqual([]);
  });
});
