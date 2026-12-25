import {
  ClaudeAgentSdkRuntime,
  __setSdkLoaderForTests,
  textBlocksOf,
} from './claude-agent-sdk.runtime';
import { withToolProgress } from './tool-progress';
import { queuedMessageText } from './queued-messages';
import type { AgentEvent, AgentRunInput } from '../maestro.types';

/**
 * The adapter's job is translation: SDK messages in, normalized `AgentEvent`s
 * out. Everything it must carry across that boundary is something a consumer
 * cannot recover on its own — which is exactly what went wrong with the tool
 * name below.
 */

const mockQuery = jest.fn();

/** The three SDK entry points this adapter touches. */
const fakeSdk = () =>
  Promise.resolve({
    query: (...args: unknown[]) => mockQuery(...args) as unknown,
    tool: (name: string) => ({ name }),
    createSdkMcpServer: (opts: unknown) => opts,
  } as never);

/**
 * The runtime reaches the SDK through a dynamic `import()` — the package is
 * ESM-only and this build is CommonJS. Jest cannot intercept that without
 * `--experimental-vm-modules`, so the adapter exposes a loader seam and the
 * fake goes in through that.
 *
 * That indirection is why the adapter had no tests, and why a `tool_result`
 * carrying no tool name reached production.
 */
beforeAll(() => {
  __setSdkLoaderForTests(fakeSdk);
});

afterAll(() => __setSdkLoaderForTests(null));

/** Feed the adapter a scripted sequence of SDK messages. */
function scriptMessages(messages: unknown[]) {
  // An async iterator is what the SDK hands back; these messages are already
  // in hand, so there is nothing here to await.
  mockQuery.mockReturnValue({
    // eslint-disable-next-line @typescript-eslint/require-await
    async *[Symbol.asyncIterator]() {
      for (const m of messages) yield m;
    },
  });
}

function assistantToolUse(id: string, name: string) {
  return {
    type: 'assistant',
    message: {
      content: [{ type: 'tool_use', id, name, input: {} }],
    },
  };
}

function userToolResult(toolUseId: string, text = 'ok', isError = false) {
  return {
    type: 'user',
    message: {
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: [{ type: 'text', text }],
          ...(isError ? { is_error: true } : {}),
        },
      ],
    },
  };
}

const INPUT: AgentRunInput = {
  ctx: { userId: 'u1', workspaceId: 'ws-1' },
  systemPrompt: 'sys',
  history: [],
  userMessage: 'hi',
  tools: [],
  model: 'claude-haiku-4-5',
  env: {},
};

async function collect(input: AgentRunInput = INPUT): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const ev of new ClaudeAgentSdkRuntime().run(input)) out.push(ev);
  return out;
}

describe('ClaudeAgentSdkRuntime', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    // Re-plant the loader: the adapter caches the resolved SDK, and a reset
    // between tests would otherwise be the only thing to clear it.
    __setSdkLoaderForTests(fakeSdk);
  });

  describe('tool progress', () => {
    it('a tool the SDK is running streams progress through the MCP handler', async () => {
      // The real SDK calls the in-process MCP tool while its own message
      // stream waits; this script does the same with the handler it was given.
      const sdkWithHandlers = () =>
        Promise.resolve({
          query: (...args: unknown[]) => mockQuery(...args) as unknown,
          tool: (
            name: string,
            _d: string,
            _s: unknown,
            handler: (a: Record<string, unknown>) => Promise<unknown>,
          ) => ({ name, handler }),
          createSdkMcpServer: (opts: unknown) => opts,
        } as never);
      __setSdkLoaderForTests(sdkWithHandlers);
      mockQuery.mockImplementation(
        (params: {
          options: {
            mcpServers: Record<
              string,
              { tools: Array<{ handler: (a: object) => Promise<unknown> }> }
            >;
          };
        }) => ({
          async *[Symbol.asyncIterator]() {
            yield assistantToolUse('call-1', 'mcp__maestro__generate_images');
            await params.options.mcpServers.maestro.tools[0].handler({});
            yield userToolResult('call-1');
          },
        }),
      );
      const run: AgentRunInput = {
        ...INPUT,
        ctx: { userId: 'u1', workspaceId: 'ws-1' },
        tools: [
          {
            name: 'generate_images',
            description: 'd',
            inputSchema: {},
            handler: async (_args, ctx) => {
              ctx.emitProgress?.({ tool: 'generate_images', n: 1 });
              await new Promise((r) => setTimeout(r, 5));
              ctx.emitProgress?.({ tool: 'generate_images', n: 2 });
              return { ok: true };
            },
          },
        ],
      };

      const events: AgentEvent[] = [];
      for await (const ev of withToolProgress(
        new ClaudeAgentSdkRuntime().run(run),
        run.ctx,
      )) {
        events.push(ev);
      }

      expect(events.map((e) => e.type)).toEqual([
        'tool_call',
        'tool_progress',
        'tool_progress',
        'tool_result',
      ]);
      expect(events[1]).toEqual({
        type: 'tool_progress',
        data: { tool: 'generate_images', n: 1 },
      });
    });
  });

  describe('tool_result events', () => {
    // Anthropic's tool_result block carries only a tool_use_id; the name is on
    // the tool_use block that opened the call. The adapter used to hard-code
    // `name: ''`, so a consumer could not tell which tool had finished — the
    // panel's step timeline left every row spinning forever.
    it('names the tool a result belongs to', async () => {
      scriptMessages([
        assistantToolUse('call-1', 'list_channels'),
        userToolResult('call-1'),
      ]);

      const events = await collect();
      const result = events.find((e) => e.type === 'tool_result');

      expect(result).toMatchObject({ id: 'call-1', name: 'list_channels' });
    });

    it('names each result when several tools run in one turn', async () => {
      scriptMessages([
        assistantToolUse('call-1', 'list_channels'),
        assistantToolUse('call-2', 'list_campaigns'),
        userToolResult('call-2'),
        userToolResult('call-1'),
      ]);

      const events = await collect();
      const names = events
        .filter((e) => e.type === 'tool_result')
        .map((e) => (e as { id: string; name: string }).name);

      // Results come back out of order — matched by id, not by arrival.
      expect(names).toEqual(['list_campaigns', 'list_channels']);
    });

    it('streams the text before a tool call ahead of it, and names call and result by the tool_use id', async () => {
      // What the service places each call in the text by (textOffset).
      const textDelta = (text: string) => ({
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text },
        },
      });
      scriptMessages([
        textDelta('Let me '),
        textDelta('check. '),
        assistantToolUse('toolu_1', 'list_channels'),
        userToolResult('toolu_1'),
        textDelta('Done.'),
      ]);

      const events = (await collect()).filter((e) =>
        ['text_delta', 'tool_call', 'tool_result'].includes(e.type),
      );
      expect(
        events.map((e) =>
          e.type === 'tool_call' || e.type === 'tool_result'
            ? `${e.type}:${e.id}`
            : e.type,
        ),
      ).toEqual([
        'text_delta',
        'text_delta',
        'tool_call:toolu_1',
        'tool_result:toolu_1',
        'text_delta',
      ]);
    });

    it('carries the error flag through', async () => {
      scriptMessages([
        assistantToolUse('call-1', 'list_channels'),
        userToolResult('call-1', 'boom', true),
      ]);

      const events = await collect();
      const result = events.find((e) => e.type === 'tool_result');

      expect(result).toMatchObject({ name: 'list_channels', isError: true });
    });

    it('keeps a view_media picture (base64) out of the event: text blocks only', async () => {
      const b64 = Buffer.from('jpeg bytes').toString('base64');
      scriptMessages([
        assistantToolUse('call-1', 'view_media'),
        {
          type: 'user',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'call-1',
                content: [
                  { type: 'text', text: '{"kind":"media_view","ok":true}' },
                  {
                    type: 'image',
                    source: {
                      type: 'base64',
                      media_type: 'image/jpeg',
                      data: b64,
                    },
                  },
                ],
              },
            ],
          },
        },
      ]);

      const events = await collect();
      const result = events.find((e) => e.type === 'tool_result');

      expect(result).toMatchObject({
        name: 'view_media',
        output: [{ type: 'text', text: '{"kind":"media_view","ok":true}' }],
      });
      expect(JSON.stringify(events)).not.toContain(b64);
    });

    it('a bare-string result becomes one text block', () => {
      expect(textBlocksOf('{"ok":true}')).toEqual([
        { type: 'text', text: '{"ok":true}' },
      ]);
      expect(textBlocksOf(undefined)).toEqual([]);
    });

    // A result with no matching call is still a result: dropping the name is
    // better than dropping the event, which would leave the caller waiting.
    it('emits a result with an empty name when the call was never seen', async () => {
      scriptMessages([userToolResult('orphan')]);

      const events = await collect();
      const result = events.find((e) => e.type === 'tool_result');

      expect(result).toMatchObject({ id: 'orphan', name: '' });
    });
  });

  it('emits a tool_call naming the tool', async () => {
    scriptMessages([assistantToolUse('call-1', 'list_channels')]);

    const events = await collect();

    expect(events.find((e) => e.type === 'tool_call')).toMatchObject({
      id: 'call-1',
      name: 'list_channels',
    });
  });

  /**
   * What a STOPPED turn is charged.
   *
   * A stopped turn never reaches the `result` message, so the running total
   * built from these `usage` events is the only figure there is — and it is
   * billed. Every case below has been wrong in this file at some point, and
   * none of them could be seen from the outside: a COMPLETED turn overwrites
   * the running total with the SDK's own aggregate, so an error here is
   * invisible until someone presses Stop.
   */
  describe('usage it reports as the turn runs', () => {
    function assistantWithUsage(
      id: string,
      usage: Record<string, number>,
      text = 'hi',
    ) {
      return {
        type: 'assistant',
        message: { id, content: [{ type: 'text', text }], usage },
      };
    }

    function lastUsage(events: AgentEvent[]) {
      const usages = events.filter((e) => e.type === 'usage');
      return usages.length
        ? (usages[usages.length - 1] as Extract<AgentEvent, { type: 'usage' }>)
            .usage
        : null;
    }

    it('sums input across steps, because each step is its own priced request', async () => {
      // Taking only the last step's figure under-bills by every earlier step,
      // and worst on the longest turns. Anthropic's own cost-tracking
      // guidance accumulates per-step input for exactly this reason.
      scriptMessages([
        assistantWithUsage('m1', { input_tokens: 100, output_tokens: 10 }),
        assistantWithUsage('m2', { input_tokens: 150, output_tokens: 20 }),
      ]);

      expect(lastUsage(await collect())).toMatchObject({
        inputTokens: 250,
        outputTokens: 30,
      });
    });

    it('counts a step once even when it called several tools', async () => {
      // A step that calls several tools emits one assistant message per tool,
      // ALL carrying that step's usage under the same message id. This is the
      // one place summing really would double-count.
      scriptMessages([
        assistantWithUsage('same-step', {
          input_tokens: 100,
          output_tokens: 10,
        }),
        assistantWithUsage('same-step', {
          input_tokens: 100,
          output_tokens: 10,
        }),
      ]);

      expect(lastUsage(await collect())).toMatchObject({
        inputTokens: 100,
        outputTokens: 10,
      });
    });

    it('counts the cached prefix, which is carved out of input_tokens', async () => {
      // `input_tokens` holds only what came AFTER the last cache breakpoint.
      // Reading it alone makes a long cached turn look nearly free.
      scriptMessages([
        assistantWithUsage('m1', {
          input_tokens: 50,
          cache_read_input_tokens: 9000,
          cache_creation_input_tokens: 1000,
          output_tokens: 5,
        }),
      ]);

      expect(lastUsage(await collect())).toMatchObject({
        inputTokens: 10050,
        outputTokens: 5,
      });
    });

    it('reports usage before the turn ends, so a stop has a figure to bill', async () => {
      // The whole reason this event exists: `done` never arrives on a stop.
      scriptMessages([
        assistantWithUsage('m1', { input_tokens: 100, output_tokens: 10 }),
      ]);

      const events = await collect();

      expect(
        events.findIndex((e) => e.type === 'usage'),
      ).toBeGreaterThanOrEqual(0);
      expect(events.some((e) => e.type === 'done')).toBe(false);
    });

    it('lets the SDK aggregate win once the turn completes', async () => {
      // `result.usage` is already totalled across steps, so `done` ASSIGNS it
      // rather than adding — adding would double the whole turn.
      scriptMessages([
        assistantWithUsage('m1', { input_tokens: 100, output_tokens: 10 }),
        {
          type: 'result',
          subtype: 'success',
          usage: { input_tokens: 120, output_tokens: 12 },
          total_cost_usd: 0.004,
        },
      ]);

      const events = await collect();
      const done = events.find((e) => e.type === 'done') as Extract<
        AgentEvent,
        { type: 'done' }
      >;

      expect(done.usage).toMatchObject({
        inputTokens: 120,
        outputTokens: 12,
        costUsd: 0.004,
      });
    });
  });

  describe('mid-turn message queue', () => {
    /** The SDK as the queue path sees it: real handlers, a streamed prompt. */
    interface QueryParams {
      prompt: string | AsyncIterable<Record<string, unknown>>;
      options: {
        extraArgs?: Record<string, string | null>;
        mcpServers: Record<
          string,
          { tools: Array<{ handler: (a: object) => Promise<unknown> }> }
        >;
      };
    }

    const sdkWithHandlers = () =>
      Promise.resolve({
        query: (...args: unknown[]) => mockQuery(...args) as unknown,
        tool: (
          name: string,
          _d: string,
          _s: unknown,
          handler: (a: Record<string, unknown>) => Promise<unknown>,
        ) => ({ name, handler }),
        createSdkMcpServer: (opts: unknown) => opts,
      } as never);

    const queuedTool = (result: unknown = { ok: true }) => ({
      name: 'list_posts',
      description: 'd',
      inputSchema: {},
      handler: () => Promise.resolve(result),
    });

    const RESULT = {
      type: 'result',
      subtype: 'success',
      usage: { input_tokens: 1, output_tokens: 1 },
      total_cost_usd: 0,
    };

    /**
     * A CLI that runs one tool, then — like the real one at the batch
     * boundary — reads what was streamed in after the prompt and echoes it
     * (`isReplay`) when `echo` says so.
     */
    function scriptQueueTurn(opts: {
      echo: boolean;
      seen: Array<Record<string, unknown>>;
      after?: unknown[];
    }) {
      mockQuery.mockImplementation((params: QueryParams) => ({
        async *[Symbol.asyncIterator]() {
          const input = (
            params.prompt as AsyncIterable<Record<string, unknown>>
          )[Symbol.asyncIterator]();
          opts.seen.push((await input.next()).value as Record<string, unknown>);
          yield assistantToolUse('call-1', 'mcp__maestro__list_posts');
          await params.options.mcpServers.maestro.tools[0].handler({});
          yield userToolResult('call-1');
          // What the CLI holds when the batch ends: sent before the result.
          const pending = await Promise.race([
            input.next(),
            new Promise<null>((r) => setTimeout(() => r(null), 20)),
          ]);
          if (pending && !pending.done) {
            const msg = pending.value;
            opts.seen.push(msg);
            if (opts.echo) {
              yield {
                type: 'user',
                isReplay: true,
                uuid: msg.uuid,
                message: { role: 'user', content: msg.message },
              };
            }
          }
          for (const m of opts.after ?? []) yield m;
          yield RESULT;
          // Never read: the runtime closes the turn on its result.
          yield { type: 'user', isReplay: true, uuid: 'late' };
          throw new Error('read past the result');
        },
      }));
    }

    function queueOf(items: Array<{ id: string; text: string }>) {
      let left = [...items];
      return {
        take: jest.fn(() => {
          const out = left;
          left = [];
          return Promise.resolve(out);
        }),
      };
    }

    beforeEach(() => __setSdkLoaderForTests(sdkWithHandlers));

    it('sends a queued message from the finished tool and reports it once the CLI takes it', async () => {
      const seen: Array<Record<string, unknown>> = [];
      scriptQueueTurn({ echo: true, seen });
      const queue = queueOf([{ id: 'q-1', text: 'also make it blue' }]);

      const events = await collect({
        ...INPUT,
        tools: [queuedTool()],
        queue,
      });

      // The prompt went in first, then the queued text, as a 'next' message
      // the CLI adds at the batch boundary.
      expect(seen[0]).toMatchObject({
        type: 'user',
        message: { role: 'user', content: 'hi' },
      });
      // Framed as an ADDITION to the work in progress, exactly as the
      // Messages-API runtime frames it — never the raw text, which read as a
      // new request replacing the old one.
      expect(seen[1]).toMatchObject({
        type: 'user',
        priority: 'next',
        message: {
          role: 'user',
          content: queuedMessageText('also make it blue'),
        },
      });
      expect(String((seen[1].message as { content: string }).content)).toMatch(
        /^The user added this while you were working\. It does not replace their earlier request/,
      );
      expect(typeof seen[1].uuid).toBe('string');
      // The documented acknowledgment flag is what makes the echo exist.
      const options = ((mockQuery.mock.calls[0] as unknown[])[0] as QueryParams)
        .options;
      expect(options.extraArgs).toEqual({ 'replay-user-messages': null });

      expect(events.map((e) => e.type)).toEqual([
        'tool_call',
        'tool_result',
        'queued_message_taken',
        'done',
      ]);
      expect(events[2]).toEqual({
        type: 'queued_message_taken',
        id: 'q-1',
        text: 'also make it blue',
        at: 0,
      });
    });

    it('hands back a message the CLI never took, and ends on the result', async () => {
      const seen: Array<Record<string, unknown>> = [];
      scriptQueueTurn({ echo: false, seen });
      const queue = queueOf([{ id: 'q-1', text: 'too late' }]);

      const events = await collect({
        ...INPUT,
        tools: [queuedTool()],
        queue,
      });

      expect(events.some((e) => e.type === 'queued_message_taken')).toBe(false);
      const types = events.map((e) => e.type);
      expect(types.slice(-2)).toEqual(['queued_messages_unconsumed', 'done']);
      expect(events[types.indexOf('queued_messages_unconsumed')]).toEqual({
        type: 'queued_messages_unconsumed',
        items: [{ id: 'q-1', text: 'too late' }],
      });
    });

    it('takes nothing after a question card', async () => {
      const seen: Array<Record<string, unknown>> = [];
      scriptQueueTurn({ echo: true, seen });
      const queue = queueOf([{ id: 'q-1', text: 'wait for me' }]);

      const events = await collect({
        ...INPUT,
        tools: [queuedTool({ kind: 'question', questions: [] })],
        queue,
      });

      expect(queue.take).not.toHaveBeenCalled();
      expect(seen).toHaveLength(1);
      expect(events.some((e) => e.type === 'queued_message_taken')).toBe(false);
    });

    it('without a queue the prompt stays a plain string', async () => {
      scriptMessages([RESULT]);
      await collect();
      const params = (mockQuery.mock.calls[0] as unknown[])[0] as QueryParams;
      expect(params.prompt).toBe('hi');
      expect(params.options.extraArgs).toBeUndefined();
    });
  });

  /**
   * The Stop hook (plan-continuation.ts): a turn that stops with its own plan
   * unfinished and nothing waiting on the user is sent back once.
   */
  describe('finishing the plan it drew (Stop hook)', () => {
    type StopHook = (
      input: Record<string, unknown>,
      toolUseId: string | undefined,
      opts: { signal: AbortSignal },
    ) => Promise<Record<string, unknown>>;
    interface HookParams {
      options: { hooks?: { Stop?: Array<{ hooks: StopHook[] }> } };
    }
    const RESULT = {
      type: 'result',
      subtype: 'success',
      usage: { input_tokens: 1, output_tokens: 1 },
      total_cost_usd: 0,
    };
    const textEvent = (text: string) => ({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text },
      },
    });
    const stopInput = (active: boolean) => ({
      hook_event_name: 'Stop',
      session_id: 's',
      transcript_path: '',
      cwd: '',
      stop_hook_active: active,
    });
    const steps = (
      ...statuses: Array<'pending' | 'active' | 'done' | 'blocked' | 'skipped'>
    ) => ({
      steps: statuses.map((status, i) => ({
        id: `s${i}`,
        label: ['Create image', 'Write caption', 'Create post'][i],
        status,
      })),
    });

    /**
     * A CLI that, like the real one, asks the Stop hook when the model ends
     * and keeps going while it blocks: three stops, the 2nd with
     * `stop_hook_active` (as the CLI sets it after a block), the 3rd without.
     */
    function scriptStops(decisions: Array<Record<string, unknown>>) {
      mockQuery.mockImplementation((params: HookParams) => ({
        async *[Symbol.asyncIterator]() {
          const hook = params.options.hooks?.Stop?.[0]?.hooks[0];
          const signal = new AbortController().signal;
          yield textEvent('Caption... Would you like changes?');
          const first =
            (await hook?.(stopInput(false), undefined, {
              signal,
            })) ?? {};
          decisions.push(first);
          if (first.decision !== 'block') {
            yield RESULT;
            return;
          }
          yield textEvent('Saved the draft.');
          decisions.push(
            (await hook?.(stopInput(true), undefined, { signal })) ?? {},
          );
          decisions.push(
            (await hook?.(stopInput(false), undefined, { signal })) ?? {},
          );
          yield RESULT;
        },
      }));
    }

    const withTurn = (turn: NonNullable<AgentRunInput['ctx']['turn']>) => ({
      ...INPUT,
      ctx: { userId: 'u1', workspaceId: 'ws-1', turn },
    });

    it('blocks the first stop of an unfinished plan, once, then lets it end', async () => {
      const decisions: Array<Record<string, unknown>> = [];
      scriptStops(decisions);

      const events = await collect(
        withTurn({ tainted: false, plan: steps('done', 'pending', 'pending') }),
      );

      expect(decisions[0]).toMatchObject({ decision: 'block' });
      expect(String(decisions[0].reason)).toContain(
        '"Write caption", "Create post" are not done',
      );
      // Given once: never a second block of the same kind.
      expect(decisions[1]).toEqual({});
      expect(decisions[2]).toEqual({});

      const types = events.map((e) =>
        e.type === 'text_delta' ? `text:${e.text}` : e.type,
      );
      expect(types.filter((t) => t === 'continuation')).toHaveLength(1);
      // Flushed before the text that finishes the task.
      expect(types.indexOf('continuation')).toBeLessThan(
        types.indexOf('text:Saved the draft.'),
      );
      expect(types[types.length - 1]).toBe('done');
      // The reason reaches the model only.
      expect(JSON.stringify(events)).not.toContain('Your plan is not finished');
    });

    it.each([
      ['a blocked step', { plan: steps('done', 'blocked', 'pending') }],
      [
        'a question card or pick grid',
        { plan: steps('active', 'pending', 'pending'), awaitingUser: true },
      ],
      ['a finished plan', { plan: steps('done', 'done', 'skipped') }],
      ['no plan this turn', {}],
      [
        'a failed last tool',
        { plan: steps('active', 'pending', 'pending'), lastToolFailed: true },
      ],
    ])('lets the turn end with %s', async (_label, state) => {
      const decisions: Array<Record<string, unknown>> = [];
      scriptStops(decisions);
      const events = await collect(withTurn({ tainted: false, ...state }));
      expect(decisions).toEqual([{}]);
      expect(events.some((e) => e.type === 'continuation')).toBe(false);
    });

    it('a turn sent back to finish is sent back once more to mark its pick grid', async () => {
      const turn: NonNullable<AgentRunInput['ctx']['turn']> = {
        tainted: false,
        plan: steps('active', 'pending', 'pending'),
      };
      const decisions: Array<Record<string, unknown>> = [];
      mockQuery.mockImplementation((params: HookParams) => ({
        async *[Symbol.asyncIterator]() {
          const hook = params.options.hooks?.Stop?.[0]?.hooks[0];
          const signal = new AbortController().signal;
          const stop = async (active: boolean) =>
            decisions.push(
              (await hook?.(stopInput(active), undefined, { signal })) ?? {},
            );
          await stop(false);
          // It made the pictures, and ended with the plan "under way".
          turn.awaitingUser = true;
          turn.pickShown = true;
          await stop(true);
          await stop(true);
          yield RESULT;
        },
      }));
      await collect(withTurn(turn));
      expect(String(decisions[0].reason)).toContain('is not finished');
      expect(String(decisions[1].reason)).toContain('Waiting for your pick');
      expect(decisions[2]).toEqual({});
    });

    it('lets a stopped turn end', async () => {
      const decisions: Array<Record<string, unknown>> = [];
      scriptStops(decisions);
      const abortController = new AbortController();
      abortController.abort();
      await collect({
        ...withTurn({
          tainted: false,
          plan: steps('done', 'pending', 'pending'),
        }),
        abortController,
      });
      expect(decisions).toEqual([{}]);
    });
  });
});
