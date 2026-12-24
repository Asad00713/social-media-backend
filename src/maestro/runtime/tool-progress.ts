import type {
  AgentEvent,
  ToolContext,
  ToolProgressData,
} from '../maestro.types';

/**
 * The progress channel: lets a tool that is still running (generate_images)
 * stream events to the client, in either runtime.
 *
 * Hand-rolled (product-specific): a queue and a race between two promises.
 * The work happens inside a tool handler, which both runtimes await while
 * their own event stream is paused — the Agent SDK waits on its in-process
 * MCP call, the Messages-API runtime on `runTool`. So the runtimes cannot
 * yield progress themselves. Instead the service hands the tool a callback
 * on the turn's ToolContext (`ctx.emitProgress`) and merges what it receives
 * into the runtime's event stream here, whichever runtime that is.
 *
 * - Events keep their order, and every event emitted before the runtime's
 *   stream ends is delivered before it ends.
 * - Once the turn has ended (the stream finished, or the consumer stopped),
 *   `emitProgress` is detached and a late call does nothing.
 * - A turn whose tools never emit behaves exactly as without this.
 */
export async function* withToolProgress(
  source: AsyncIterable<AgentEvent>,
  ctx: ToolContext,
): AsyncGenerator<AgentEvent> {
  const queue: ToolProgressData[] = [];
  let wake: (() => void) | null = null;
  let open = true;
  const emit = (data: ToolProgressData): void => {
    if (!open) return;
    queue.push(data);
    wake?.();
    wake = null;
  };
  ctx.emitProgress = emit;

  const iterator = source[Symbol.asyncIterator]();
  let pending: Promise<IteratorResult<AgentEvent>> | null = null;
  try {
    while (true) {
      while (queue.length) {
        yield { type: 'tool_progress', data: queue.shift()! };
      }
      pending ??= iterator.next();
      const queued = new Promise<'progress'>((resolve) => {
        wake = () => resolve('progress');
      });
      const next = await Promise.race([pending, queued]);
      if (next === 'progress') continue;
      wake = null;
      pending = null;
      if (next.done) break;
      yield next.value;
    }
    // Anything emitted in the same tick the stream ended still belongs to it.
    while (queue.length) {
      yield { type: 'tool_progress', data: queue.shift()! };
    }
  } finally {
    open = false;
    queue.length = 0;
    if (ctx.emitProgress === emit) delete ctx.emitProgress;
    if (pending) {
      // A `next()` is still running: ask the source to stop without waiting
      // for it, or a stopped turn would hang on the very call it is ending.
      void iterator.return?.().catch(() => undefined);
    } else {
      await iterator.return?.();
    }
  }
}
