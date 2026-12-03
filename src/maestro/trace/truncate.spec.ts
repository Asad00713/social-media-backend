import {
  capField,
  capSteps,
  overCap,
  PREVIEW_MAX_BYTES,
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
      step({ seq: i + 1, output: 'a'.repeat(3000) }),
    );
    const capped = capSteps(many);
    expect(capped[0].output).toBe('a'.repeat(3000));
    expect(capped[39].output).toMatchObject({ truncated: true });
  });

  it('refuses the args pass ALL OR NOTHING, rather than part way', () => {
    // Args are bought for the whole array or not at all: if 40 steps' args do
    // not fit together, no individual step's args are worth the space either,
    // and a half-populated set reads as a turn that stopped sending arguments.
    const many = Array.from({ length: 40 }, (_, i) =>
      step({ seq: i + 1, args: { blob: 'a'.repeat(3000) } }),
    );
    const capped = capSteps(many);
    const kept = capped.filter(
      (s) =>
        !(
          typeof s.args === 'object' &&
          s.args !== null &&
          'truncated' in s.args
        ),
    );
    expect(kept).toHaveLength(0);
    expect(bytes(capped)).toBeLessThanOrEqual(TRACE_MAX_BYTES);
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

describe('what the trace cap spends its budget on', () => {
  /** 40 steps with tiny args and a large output each. */
  function bigOutputs(): TraceStep[] {
    return Array.from({ length: 40 }, (_, i) => ({
      seq: i + 1,
      name: 'list_posts',
      args: { page: i },
      ok: true,
      durationMs: 10,
      output: 'z'.repeat(4000),
    }));
  }

  it('keeps the args of EVERY step, even when the outputs blow the budget', () => {
    // The first cut traded a whole step at a time, so 25 of 40 steps lost
    // their args — all 40 of which together cost 471 bytes of a 65,536-byte
    // budget. Args are what identify a call; trading them for one step's
    // output is never the right exchange.
    const capped = capSteps(bigOutputs());
    expect(capped.map((st) => st.args)).toEqual(
      bigOutputs().map((st) => st.args),
    );
  });

  it('spends the REST of the budget on outputs, front first', () => {
    const capped = capSteps(bigOutputs());
    expect(capped[0].output).toBe('z'.repeat(4000));
    expect(capped[39].output).toMatchObject({ truncated: true });
    expect(bytes(capped)).toBeLessThanOrEqual(TRACE_MAX_BYTES);
  });

  it('says WHY a payload was dropped, so bytes: 0 is never ambiguous', () => {
    // Three different cuts used to look identical to a reader: over the field
    // cap, over the trace cap, and unserialisable.
    const capped = capSteps(bigOutputs());
    expect(capped[39].output).toMatchObject({
      reason: 'trace-cap',
      // The real size, so the marker cannot read as "the field was empty".
      bytes: bytes('z'.repeat(4000)),
    });
  });

  it('flags an unserialisable value as such, not as an oversized one', () => {
    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;
    expect(capField(circular)).toMatchObject({
      truncated: true,
      reason: 'unserialisable',
    });
  });

  it('leaves no reason on a plain over-the-field-cap cut', () => {
    const capped = capField('x'.repeat(STEP_FIELD_MAX_BYTES + 10)) as {
      reason?: string;
    };
    expect(capped.reason).toBeUndefined();
  });
});

describe('the preview of an oversized string', () => {
  it('is the text itself, not its JSON encoding', () => {
    // Slicing `JSON.stringify(value)` leaves the opening quote in the preview
    // and turns every newline into a literal \\n.
    const big = `line one\nline two\n${'x'.repeat(STEP_FIELD_MAX_BYTES)}`;
    const capped = capField(big) as { preview: string };
    expect(capped.preview.startsWith('line one')).toBe(true);
    expect(capped.preview).toContain('\n');
    expect(capped.preview).not.toContain('\\n');
  });

  it('never splits a multi-byte character', () => {
    // A byte-wise cut through a 2-byte char yields U+FFFD. `é` is 2 bytes, so
    // a 512-byte cut lands mid-character for some lengths.
    const big = 'é'.repeat(STEP_FIELD_MAX_BYTES);
    const capped = capField(big) as { preview: string };
    expect(capped.preview).not.toContain('�');
    expect(capped.preview.startsWith('é')).toBe(true);
  });

  it('never splits a surrogate pair', () => {
    // An emoji is two UTF-16 code units; cutting between them is also a
    // broken character, which a `.slice()` on the string would do.
    const big = '👍'.repeat(STEP_FIELD_MAX_BYTES);
    const capped = capField(big) as { preview: string };
    expect(capped.preview).not.toContain('�');
    expect([...capped.preview].every((ch) => ch === '👍')).toBe(true);
  });

  it('stays inside its byte ceiling for a multi-byte script', () => {
    const big = 'ا'.repeat(STEP_FIELD_MAX_BYTES);
    const capped = capField(big) as { preview: string };
    expect(Buffer.byteLength(capped.preview, 'utf8')).toBeLessThanOrEqual(
      PREVIEW_MAX_BYTES,
    );
  });
});

describe('overCap, the size guard itself', () => {
  it('is false for an array that fits', () => {
    expect(overCap([step()])).toBe(false);
  });

  it('is true for an array over the cap', () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      step({ seq: i + 1, output: 'z'.repeat(4000) }),
    );
    expect(overCap(many)).toBe(true);
  });

  it('fails CLOSED on an array it cannot measure', () => {
    // ⚠ `?? 0` here would make an unmeasurable trace look FREE — the exact
    // shape of the error_logs blowup (738 MB / 2.1M rows) this file exists to
    // avoid. Unreachable from capSteps, because capField sanitises first,
    // which is precisely why it needs its own test: a mutation flipping the
    // guard open otherwise survives the whole suite.
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const unmeasurable = [step({ args: circular })];
    expect(() => JSON.stringify(unmeasurable)).toThrow();
    expect(overCap(unmeasurable)).toBe(true);
  });
});
