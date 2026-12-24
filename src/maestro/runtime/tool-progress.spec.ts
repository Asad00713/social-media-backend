import { withToolProgress } from './tool-progress';
import type { AgentEvent, ToolContext } from '../maestro.types';

const text = (t: string): AgentEvent => ({ type: 'text_delta', text: t });
const DONE: AgentEvent = {
  type: 'done',
  usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
};

/** A gate a scripted source waits on, opened by the test. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

describe('withToolProgress', () => {
  it('passes a stream with no progress through unchanged', async () => {
    const ctx: ToolContext = { userId: 'u', workspaceId: 'w' };
    async function* source() {
      yield text('a');
      await Promise.resolve();
      yield DONE;
    }
    const out: AgentEvent[] = [];
    for await (const ev of withToolProgress(source(), ctx)) out.push(ev);
    expect(out).toEqual([text('a'), DONE]);
  });

  it('delivers progress while the source is still waiting on a running tool', async () => {
    const ctx: ToolContext = { userId: 'u', workspaceId: 'w' };
    const toolDone = gate();
    async function* source() {
      yield text('before');
      // The runtime is paused inside the tool; the tool emits meanwhile.
      await toolDone.opened;
      yield text('after');
    }
    const out: AgentEvent[] = [];
    for await (const ev of withToolProgress(source(), ctx)) {
      out.push(ev);
      if (ev.type === 'text_delta' && ev.text === 'before') {
        ctx.emitProgress?.({ tool: 't', step: 1 });
        setTimeout(() => {
          ctx.emitProgress?.({ tool: 't', step: 2 });
          setTimeout(() => toolDone.open(), 5);
        }, 5);
      }
    }
    expect(out).toEqual([
      text('before'),
      { type: 'tool_progress', data: { tool: 't', step: 1 } },
      { type: 'tool_progress', data: { tool: 't', step: 2 } },
      text('after'),
    ]);
  });

  it('nothing is delivered after the turn ended, and the callback is detached', async () => {
    const ctx: ToolContext = { userId: 'u', workspaceId: 'w' };
    let late: ToolContext['emitProgress'];
    async function* source() {
      late = ctx.emitProgress;
      await Promise.resolve();
      yield DONE;
    }
    const out: AgentEvent[] = [];
    for await (const ev of withToolProgress(source(), ctx)) out.push(ev);
    late?.({ tool: 't', late: true });
    expect(out).toEqual([DONE]);
    expect(ctx.emitProgress).toBeUndefined();
  });

  it('a consumer that stops mid-tool does not hang, and later emits are dropped', async () => {
    const ctx: ToolContext = { userId: 'u', workspaceId: 'w' };
    const never = gate();
    let finished = false;
    async function* source() {
      try {
        yield text('x');
        await never.opened;
        yield text('never');
      } finally {
        finished = true;
      }
    }
    const emit = { fn: undefined as ToolContext['emitProgress'] };
    for await (const ev of withToolProgress(source(), ctx)) {
      if (ev.type === 'text_delta') {
        emit.fn = ctx.emitProgress;
        // Emitted while the source is blocked inside the tool.
        setTimeout(() => emit.fn?.({ tool: 't' }), 5);
        continue;
      }
      // The first progress event: stop the turn here.
      break;
    }
    expect(ctx.emitProgress).toBeUndefined();
    expect(finished).toBe(false); // still blocked: we did not wait for it
    expect(() => emit.fn?.({ tool: 't' })).not.toThrow();
    never.open();
    await new Promise((r) => setTimeout(r, 5));
    expect(finished).toBe(true);
  });
});
