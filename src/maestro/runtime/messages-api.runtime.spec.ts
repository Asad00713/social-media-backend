import { z } from 'zod';
import { MessagesApiRuntime } from './messages-api.runtime';
import { withToolProgress } from './tool-progress';
import { queuedMessageText, STEERED_MESSAGE_PREAMBLE } from './queued-messages';
import { MAESTRO_API_RUNTIME_KEY_ENV } from '../auth/agent-auth';
import { ToolResultWithImages } from '../tools/run-tool';
import { createPlanTools } from '../tools/plan.tools';
import type {
  AgentEvent,
  AgentRunInput,
  AgentToolDefinition,
} from '../maestro.types';

/**
 * The Agent SDK gave us the agentic loop; here it is written by hand, so the
 * parts it used to own are the parts that can now be wrong: feeding tool
 * results back, replaying the assistant turn verbatim (thinking blocks carry
 * signatures the API verifies), accumulating usage across round trips, and
 * stopping. Each of those is a test below.
 */

/** The request body the runtime sent, as far as these tests inspect it. */
interface SentBody {
  messages: Array<Record<string, unknown>>;
  system: Array<{ type: string; text: string; cache_control?: unknown }>;
  tools: Array<{
    name: string;
    input_schema: { properties?: Record<string, { description?: string }> };
    cache_control?: unknown;
  }>;
  thinking?: { type: string; budget_tokens: number };
  max_tokens: number;
}

const mockStream = jest.fn<unknown, [SentBody, ...unknown[]]>();
jest.mock('@anthropic-ai/sdk', () => ({
  __esModule: true,
  default: class {
    messages = {
      stream: (body: SentBody, ...rest: unknown[]) => mockStream(body, ...rest),
    };
  },
}));

/** One streamed reply: the deltas it emits, then the message it settles to. */
function scriptReply(opts: {
  deltas?: Array<
    | { type: 'text_delta'; text: string }
    | { type: 'thinking_delta'; thinking: string }
  >;
  content: unknown[];
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}) {
  const events = (opts.deltas ?? []).map((delta) => ({
    type: 'content_block_delta' as const,
    delta,
  }));
  return {
    // eslint-disable-next-line @typescript-eslint/require-await -- scripted
    async *[Symbol.asyncIterator]() {
      for (const ev of events) yield ev;
    },
    finalMessage: () =>
      Promise.resolve({
        content: opts.content,
        usage: {
          input_tokens: opts.inputTokens ?? 10,
          output_tokens: opts.outputTokens ?? 5,
          ...(opts.cacheReadTokens !== undefined
            ? { cache_read_input_tokens: opts.cacheReadTokens }
            : {}),
          ...(opts.cacheCreationTokens !== undefined
            ? { cache_creation_input_tokens: opts.cacheCreationTokens }
            : {}),
        },
      }),
  };
}

const tool = (
  over: Partial<AgentToolDefinition> = {},
): AgentToolDefinition => ({
  name: 'list_posts',
  description: 'List posts',
  inputSchema: { status: z.string().optional().describe('Filter by status') },
  handler: () => Promise.resolve({ posts: [] }),
  ...over,
});

const input = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
  ctx: { userId: 'u-1', workspaceId: 'w-1' },
  systemPrompt: 'You are Maestro.',
  history: [],
  userMessage: 'what is scheduled?',
  tools: [tool()],
  model: 'claude-sonnet-4-5',
  env: { ANTHROPIC_API_KEY: 'sk-test' },
  ...over,
});

async function collect(input: AgentRunInput): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const ev of new MessagesApiRuntime().run(input)) out.push(ev);
  return out;
}

/** The text a tool_result event carries, through its content blocks. */
function textOf(ev: AgentEvent | undefined): string {
  if (ev?.type !== 'tool_result') throw new Error('not a tool_result');
  return ev.output.map((b) => b.text).join('');
}

/** The `messages` array of the Nth API call. */
function messagesOfCall(n: number): Array<Record<string, unknown>> {
  return mockStream.mock.calls[n][0].messages;
}

/** The whole request body of the Nth API call. */
function bodyOfCall(n: number): SentBody {
  return mockStream.mock.calls[n][0];
}

describe('MessagesApiRuntime', () => {
  beforeEach(() => mockStream.mockReset());

  describe('the event stream it produces', () => {
    it('yields text and thinking deltas as they stream', async () => {
      mockStream.mockReturnValue(
        scriptReply({
          deltas: [
            { type: 'thinking_delta', thinking: 'Let me check.' },
            { type: 'text_delta', text: 'Two posts' },
          ],
          content: [{ type: 'text', text: 'Two posts' }],
        }),
      );

      const events = await collect(input());
      // `usage` lands once the reply is complete and before `done`: the
      // running spend is reported as it accrues, so a turn the user stops can
      // still be charged what it used.
      expect(events.map((e) => e.type)).toEqual([
        'thinking_delta',
        'text_delta',
        'usage',
        'done',
      ]);
    });

    it('reports a tool call and its result, then the answer', async () => {
      mockStream
        .mockReturnValueOnce(
          scriptReply({
            content: [
              { type: 'tool_use', id: 't-1', name: 'list_posts', input: {} },
            ],
          }),
        )
        .mockReturnValueOnce(
          scriptReply({
            deltas: [{ type: 'text_delta', text: 'Nothing scheduled.' }],
            content: [{ type: 'text', text: 'Nothing scheduled.' }],
          }),
        );

      const events = await collect(input());
      // One `usage` per model round — the tool round and the answer round —
      // each carrying the running total rather than that round's own spend.
      expect(events.map((e) => e.type)).toEqual([
        'usage',
        'tool_call',
        'tool_result',
        'text_delta',
        'usage',
        'done',
      ]);
    });

    it('streams the text before a tool call ahead of it, and names call and result by the tool_use id', async () => {
      // What the service places each call in the text by (textOffset).
      mockStream
        .mockReturnValueOnce(
          scriptReply({
            deltas: [{ type: 'text_delta', text: 'Let me check. ' }],
            content: [
              { type: 'text', text: 'Let me check. ' },
              {
                type: 'tool_use',
                id: 'toolu_1',
                name: 'list_posts',
                input: {},
              },
              {
                type: 'tool_use',
                id: 'toolu_2',
                name: 'list_posts',
                input: {},
              },
            ],
          }),
        )
        .mockReturnValueOnce(
          scriptReply({
            deltas: [{ type: 'text_delta', text: 'Done.' }],
            content: [{ type: 'text', text: 'Done.' }],
          }),
        );

      const events = (await collect(input())).filter((e) => e.type !== 'usage');
      expect(
        events.map((e) =>
          e.type === 'tool_call' || e.type === 'tool_result'
            ? `${e.type}:${e.id}`
            : e.type,
        ),
      ).toEqual([
        'text_delta',
        'tool_call:toolu_1',
        'tool_result:toolu_1',
        'tool_call:toolu_2',
        'tool_result:toolu_2',
        'text_delta',
        'done',
      ]);
    });

    it('a running tool streams progress between its call and its result', async () => {
      mockStream
        .mockReturnValueOnce(
          scriptReply({
            content: [
              { type: 'tool_use', id: 't-1', name: 'list_posts', input: {} },
            ],
          }),
        )
        .mockReturnValueOnce(
          scriptReply({ content: [{ type: 'text', text: 'Done.' }] }),
        );
      const run = input({
        tools: [
          tool({
            handler: async (_args, ctx) => {
              ctx.emitProgress?.({ tool: 'list_posts', step: 1 });
              await new Promise((r) => setTimeout(r, 5));
              ctx.emitProgress?.({ tool: 'list_posts', step: 2 });
              return { posts: [] };
            },
          }),
        ],
      });

      const events: AgentEvent[] = [];
      for await (const ev of withToolProgress(
        new MessagesApiRuntime().run(run),
        run.ctx,
      )) {
        events.push(ev);
      }

      expect(events.map((e) => e.type)).toEqual([
        'usage',
        'tool_call',
        'tool_progress',
        'tool_progress',
        'tool_result',
        'usage',
        'done',
      ]);
      expect(run.ctx.emitProgress).toBeUndefined();
    });

    it('errors rather than calling out with no key', async () => {
      const events = await collect(input({ env: {} }));
      expect(events).toEqual([
        {
          type: 'error',
          message:
            'Maestro is not configured: the API runtime needs an Anthropic API key.',
        },
      ]);
      expect(mockStream).not.toHaveBeenCalled();
    });

    // Local dev runs MAESTRO_AUTH_MODE=subscription, which strips
    // ANTHROPIC_API_KEY so the SDK subprocess uses Claude Code's OAuth. This
    // runtime has no OAuth path, so it must find the key parked aside — or it
    // is dead in exactly the setup it gets developed in.
    // The consumer digs the tool's JSON out of a text block to find
    // references, media, question cards and web results. A bare string parses
    // as none of those — the answer arrives with its links hollowed out.
    it('yields tool output as content blocks, not a bare string', async () => {
      mockStream
        .mockReturnValueOnce(
          scriptReply({
            content: [
              { type: 'tool_use', id: 't-1', name: 'list_posts', input: {} },
            ],
          }),
        )
        .mockReturnValueOnce(
          scriptReply({ content: [{ type: 'text', text: 'Done' }] }),
        );

      const events = await collect(
        input({
          tools: [
            tool({ handler: () => Promise.resolve({ kind: 'reference' }) }),
          ],
        }),
      );

      const result = events.find((e) => e.type === 'tool_result');
      expect(Array.isArray((result as { output: unknown }).output)).toBe(true);
      expect(result).toMatchObject({
        output: [{ type: 'text', text: '{"kind":"reference"}' }],
      });
    });

    it('uses the key parked aside by subscription mode', async () => {
      mockStream.mockReturnValue(
        scriptReply({
          deltas: [{ type: 'text_delta', text: 'Two posts' }],
          content: [{ type: 'text', text: 'Two posts' }],
        }),
      );

      const events = await collect(
        input({ env: { [MAESTRO_API_RUNTIME_KEY_ENV]: 'sk-parked' } }),
      );

      expect(events.filter((e) => e.type === 'error')).toEqual([]);
      expect(events.map((e) => e.type)).toEqual([
        'text_delta',
        'usage',
        'done',
      ]);
    });
  });

  describe('the loop', () => {
    it('feeds the tool result back so the model can answer', async () => {
      const handler = jest
        .fn<Promise<unknown>, unknown[]>()
        .mockResolvedValue({ posts: ['a'] });
      mockStream
        .mockReturnValueOnce(
          scriptReply({
            content: [
              {
                type: 'tool_use',
                id: 't-1',
                name: 'list_posts',
                input: { status: 'draft' },
              },
            ],
          }),
        )
        .mockReturnValueOnce(
          scriptReply({ content: [{ type: 'text', text: 'One draft.' }] }),
        );

      await collect(input({ tools: [tool({ handler })] }));

      // The tool ran with the model's own arguments...
      expect(handler).toHaveBeenCalledWith(
        { status: 'draft' },
        { userId: 'u-1', workspaceId: 'w-1' },
      );
      // ...and its result went back as a tool_result the model can read.
      const second = messagesOfCall(1);
      const last = second[second.length - 1];
      expect(last.role).toBe('user');
      const blocks = last.content as Array<Record<string, unknown>>;
      expect(blocks[0]).toMatchObject({
        type: 'tool_result',
        tool_use_id: 't-1',
      });
      expect(String(blocks[0].content)).toContain('posts');
    });

    it('a tool that returns pictures: image blocks to the MODEL, text only in the event', async () => {
      const b64 = Buffer.from('jpeg bytes').toString('base64');
      const handler = jest
        .fn<Promise<unknown>, unknown[]>()
        .mockResolvedValue(
          new ToolResultWithImages({ kind: 'media_view', ok: true }, [
            { mediaType: 'image/jpeg', data: b64 },
          ]),
        );
      mockStream
        .mockReturnValueOnce(
          scriptReply({
            content: [
              { type: 'tool_use', id: 't-1', name: 'view_media', input: {} },
            ],
          }),
        )
        .mockReturnValueOnce(
          scriptReply({ content: [{ type: 'text', text: 'A red logo.' }] }),
        );

      const events = await collect(
        input({ tools: [tool({ name: 'view_media', handler })] }),
      );

      const second = messagesOfCall(1);
      const [result] = second[second.length - 1].content as Array<
        Record<string, unknown>
      >;
      expect(result).toMatchObject({ type: 'tool_result', tool_use_id: 't-1' });
      expect(result.content).toEqual([
        {
          type: 'text',
          text: JSON.stringify({ kind: 'media_view', ok: true }),
        },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/jpeg', data: b64 },
        },
      ]);
      // The client stream never carries the base64.
      const ev = events.find((e) => e.type === 'tool_result');
      expect(ev && ev.type === 'tool_result' && ev.output).toEqual([
        {
          type: 'text',
          text: JSON.stringify({ kind: 'media_view', ok: true }),
        },
      ]);
      expect(JSON.stringify(events)).not.toContain(b64);
    });

    it('replays the assistant turn verbatim, thinking blocks included', async () => {
      // The API verifies a thinking block's signature against the tool result
      // that follows it. Dropping or rewriting the block rejects the request.
      const thinking = {
        type: 'thinking',
        thinking: 'I should look this up.',
        signature: 'sig-abc',
      };
      mockStream
        .mockReturnValueOnce(
          scriptReply({
            content: [
              thinking,
              { type: 'tool_use', id: 't-1', name: 'list_posts', input: {} },
            ],
          }),
        )
        .mockReturnValueOnce(
          scriptReply({ content: [{ type: 'text', text: 'Done.' }] }),
        );

      await collect(input());

      const second = messagesOfCall(1);
      const assistant = second[second.length - 2];
      expect(assistant.role).toBe('assistant');
      expect(assistant.content).toContainEqual(thinking);
    });

    it('surfaces a failed tool as a result, not a dead turn', async () => {
      // The model can read "that failed" and try something else; a throw would
      // abandon the answer mid-turn.
      mockStream
        .mockReturnValueOnce(
          scriptReply({
            content: [
              { type: 'tool_use', id: 't-1', name: 'list_posts', input: {} },
            ],
          }),
        )
        .mockReturnValueOnce(
          scriptReply({ content: [{ type: 'text', text: 'Sorry.' }] }),
        );

      const events = await collect(
        input({
          tools: [
            tool({ handler: () => Promise.reject(new Error('DB is down')) }),
          ],
        }),
      );

      const result = events.find((e) => e.type === 'tool_result');
      expect(result).toMatchObject({ isError: true });
      expect(textOf(result)).toContain('DB is down');
      // The turn still finished.
      expect(events[events.length - 1].type).toBe('done');
    });

    it('answers a tool the model invented instead of crashing', async () => {
      mockStream
        .mockReturnValueOnce(
          scriptReply({
            content: [
              { type: 'tool_use', id: 't-1', name: 'no_such_tool', input: {} },
            ],
          }),
        )
        .mockReturnValueOnce(
          scriptReply({ content: [{ type: 'text', text: 'Never mind.' }] }),
        );

      const events = await collect(input());
      const result = events.find((e) => e.type === 'tool_result');
      expect(result).toMatchObject({ isError: true });
      expect(events[events.length - 1].type).toBe('done');
    });

    it('stops at maxTurns rather than looping forever', async () => {
      // A model that keeps calling tools must not run up an unbounded bill.
      mockStream.mockReturnValue(
        scriptReply({
          content: [
            { type: 'tool_use', id: 't-1', name: 'list_posts', input: {} },
          ],
        }),
      );

      const events = await collect(input({ maxTurns: 3 }));
      expect(mockStream).toHaveBeenCalledTimes(3);
      expect(events[events.length - 1].type).toBe('done');
    });
  });

  describe('what it reports back', () => {
    it('adds up usage across every round trip', async () => {
      // The user is billed for the turn, not for each call inside it.
      mockStream
        .mockReturnValueOnce(
          scriptReply({
            content: [
              { type: 'tool_use', id: 't-1', name: 'list_posts', input: {} },
            ],
            inputTokens: 100,
            outputTokens: 20,
          }),
        )
        .mockReturnValueOnce(
          scriptReply({
            content: [{ type: 'text', text: 'Done.' }],
            inputTokens: 150,
            outputTokens: 30,
          }),
        );

      const events = await collect(input());
      const done = events[events.length - 1] as Extract<
        AgentEvent,
        { type: 'done' }
      >;
      expect(done.usage.inputTokens).toBe(250);
      expect(done.usage.outputTokens).toBe(50);
      expect(done.usage.costUsd).toBeGreaterThan(0);
    });

    it('counts the cached prefix, which is carved out of input_tokens', async () => {
      // This runtime marks a cache breakpoint, so `input_tokens` holds only
      // what came AFTER it — the prefix is reported in its own two fields.
      // Reading `input_tokens` alone made a long cached turn, which is most of
      // this path's traffic after the first round, look nearly free.
      mockStream.mockReturnValue(
        scriptReply({
          content: [{ type: 'text', text: 'hi' }],
          inputTokens: 50,
          cacheReadTokens: 9000,
          cacheCreationTokens: 1000,
          outputTokens: 5,
        }),
      );

      const events = await collect(input());
      const done = events[events.length - 1] as Extract<
        AgentEvent,
        { type: 'done' }
      >;
      expect(done.usage.inputTokens).toBe(10050);
    });

    it('prices an unknown model rather than reporting it as free', async () => {
      mockStream.mockReturnValue(
        scriptReply({
          content: [{ type: 'text', text: 'hi' }],
          inputTokens: 1000,
          outputTokens: 1000,
        }),
      );

      const events = await collect(input({ model: 'claude-something-new' }));
      const done = events[events.length - 1] as Extract<
        AgentEvent,
        { type: 'done' }
      >;
      expect(done.usage.costUsd).toBeGreaterThan(0);
    });
  });

  describe('what it sends', () => {
    it('turns a Zod shape into a schema keeping descriptions', async () => {
      // The model chooses arguments by reading these; losing them quietly
      // makes it worse at picking them.
      mockStream.mockReturnValue(
        scriptReply({ content: [{ type: 'text', text: 'hi' }] }),
      );

      await collect(input());
      const tools = mockStream.mock.calls[0][0].tools;
      expect(tools[0].name).toBe('list_posts');
      expect(tools[0].input_schema.properties?.status?.description).toBe(
        'Filter by status',
      );
    });

    it('replays history as real turns', async () => {
      mockStream.mockReturnValue(
        scriptReply({ content: [{ type: 'text', text: 'hi' }] }),
      );

      await collect(
        input({
          history: [
            { role: 'user', content: 'earlier question' },
            { role: 'assistant', content: 'earlier answer' },
          ],
        }),
      );

      const sent = messagesOfCall(0);
      expect(sent).toHaveLength(3);
      expect(sent[0]).toEqual({ role: 'user', content: 'earlier question' });
      expect(sent[1]).toEqual({
        role: 'assistant',
        content: 'earlier answer',
      });
    });

    it('asks for thinking, so it reasons like the SDK does', async () => {
      mockStream.mockReturnValue(
        scriptReply({ content: [{ type: 'text', text: 'hi' }] }),
      );

      await collect(input());
      const body = mockStream.mock.calls[0][0];
      expect(body.thinking?.type).toBe('enabled');
      // Must leave room for the answer on top of the thinking budget, or the
      // API rejects the request outright.
      expect(body.max_tokens).toBeGreaterThan(body.thinking!.budget_tokens);
    });
  });

  /**
   * Caching is a prefix match over tools -> system -> messages, so a breakpoint
   * only pays off if everything before it is byte-identical next time. The
   * tools and the system prompt are; the transcript is not, which is why the
   * last cached thing is the end of the system prompt.
   *
   * This matters more here than in a single-shot call: one user turn runs the
   * loop up to eight times, and every pass resends the whole prompt and all
   * the tool definitions.
   */
  describe('prompt caching', () => {
    it('marks the last tool, so the whole tool list is cached', async () => {
      mockStream.mockReturnValue(
        scriptReply({ content: [{ type: 'text', text: 'ok' }] }),
      );
      await collect(
        input({ tools: [tool({ name: 'a' }), tool({ name: 'b' })] }),
      );
      const { tools } = bodyOfCall(0);
      expect(tools[0].cache_control).toBeUndefined();
      expect(tools[tools.length - 1].cache_control).toEqual({
        type: 'ephemeral',
      });
    });

    it('marks the second-to-last system block, leaving the daily date outside', async () => {
      // The LAST system block is today's date, which changes at midnight.
      // Marking that one would move the breakpoint onto text that is new
      // every day, so the first turn of each day would write a fresh entry
      // and read nothing back -- the cache would quietly stop paying for
      // itself. Marking the block before it keeps the constant prefix
      // cacheable and lets the date ride along uncached.
      mockStream.mockReturnValue(
        scriptReply({ content: [{ type: 'text', text: 'ok' }] }),
      );
      await collect(
        input({
          systemPrompt: [
            'Static product knowledge.',
            'Tone: warm.',
            'Today is 2026-10-01.',
          ],
        }),
      );
      const { system } = bodyOfCall(0);
      expect(system).toHaveLength(3);
      expect(system[0].cache_control).toBeUndefined();
      expect(system[1].cache_control).toEqual({ type: 'ephemeral' });
      expect(system[2].cache_control).toBeUndefined();
    });

    it('still caches a single-block prompt', async () => {
      // With nothing to hold out, the only block IS the stable prefix -- the
      // hold-out rule must not leave such a prompt uncached entirely.
      mockStream.mockReturnValue(
        scriptReply({ content: [{ type: 'text', text: 'ok' }] }),
      );
      await collect(input({ systemPrompt: 'Static product knowledge.' }));
      const { system } = bodyOfCall(0);
      expect(system).toHaveLength(1);
      expect(system[0].cache_control).toEqual({ type: 'ephemeral' });
    });

    it('does not mark the transcript, which changes every turn', async () => {
      mockStream.mockReturnValue(
        scriptReply({ content: [{ type: 'text', text: 'ok' }] }),
      );
      await collect(input());
      for (const message of messagesOfCall(0)) {
        expect(message).not.toHaveProperty('cache_control');
      }
    });

    it('keeps the breakpoints on every pass of the loop', async () => {
      // The loop is where this earns its money: the second call resends the
      // same tools and prompt, and must still be able to read them from cache.
      mockStream
        .mockReturnValueOnce(
          scriptReply({
            content: [{ type: 'tool_use', id: 't1', name: 'a', input: {} }],
          }),
        )
        .mockReturnValueOnce(
          scriptReply({ content: [{ type: 'text', text: 'done' }] }),
        );
      await collect(input({ tools: [tool({ name: 'a' })] }));
      expect(mockStream).toHaveBeenCalledTimes(2);
      for (const call of [0, 1]) {
        const body = bodyOfCall(call);
        expect(body.tools[body.tools.length - 1].cache_control).toEqual({
          type: 'ephemeral',
        });
        // Single-block prompt in this fixture, so the breakpoint is on it.
        expect(body.system[0].cache_control).toEqual({
          type: 'ephemeral',
        });
      }
    });
  });

  describe('mid-turn message queue', () => {
    const toolTurn = (...ids: string[]) =>
      scriptReply({
        content: ids.map((id) => ({
          type: 'tool_use',
          id,
          name: 'list_posts',
          input: {},
        })),
      });
    const answer = () =>
      scriptReply({ content: [{ type: 'text', text: 'Done.' }] });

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

    it('adds queued text to the user message that carries the tool results', async () => {
      mockStream
        .mockReturnValueOnce(toolTurn('t-1', 't-2'))
        .mockReturnValueOnce(answer());
      const queue = queueOf([
        { id: 'q-1', text: 'also make it blue' },
        { id: 'q-2', text: 'and post at 9' },
      ]);

      const events = await collect(input({ queue }));

      // The second call's last message: both results first, then the text.
      const sent = messagesOfCall(1);
      const last = sent[sent.length - 1] as {
        role: string;
        content: Array<{ type: string; text?: string }>;
      };
      expect(last.role).toBe('user');
      expect(last.content.map((b) => b.type)).toEqual([
        'tool_result',
        'tool_result',
        'text',
        'text',
      ]);
      // Framed as additions to the current work, the same text the Agent SDK
      // runtime pushes.
      expect(last.content[2].text).toBe(queuedMessageText('also make it blue'));
      expect(last.content[3].text).toBe(queuedMessageText('and post at 9'));
      expect(last.content[2].text).toContain(STEERED_MESSAGE_PREAMBLE);

      // Reported in order, placed after the second tool call (index 1).
      const taken = events.filter((e) => e.type === 'queued_message_taken');
      expect(taken).toEqual([
        {
          type: 'queued_message_taken',
          id: 'q-1',
          text: 'also make it blue',
          at: 1,
        },
        {
          type: 'queued_message_taken',
          id: 'q-2',
          text: 'and post at 9',
          at: 1,
        },
      ]);
      // After the tool results, before the answer.
      const types = events.map((e) => e.type);
      expect(types.indexOf('queued_message_taken')).toBeGreaterThan(
        types.lastIndexOf('tool_result'),
      );
    });

    it('a picture result and queued text both reach the model, in that order', async () => {
      const b64 = Buffer.from('jpeg bytes').toString('base64');
      mockStream
        .mockReturnValueOnce(toolTurn('t-1'))
        .mockReturnValueOnce(answer());
      const queue = queueOf([{ id: 'q-1', text: 'is it the red one?' }]);

      await collect(
        input({
          queue,
          tools: [
            tool({
              name: 'list_posts',
              handler: () =>
                Promise.resolve(
                  new ToolResultWithImages({ kind: 'media_view', ok: true }, [
                    { mediaType: 'image/jpeg', data: b64 },
                  ]),
                ),
            }),
          ],
        }),
      );

      const sent = messagesOfCall(1);
      const last = sent[sent.length - 1] as {
        content: Array<{ type: string; text?: string; content?: unknown }>;
      };
      expect(last.content.map((b) => b.type)).toEqual(['tool_result', 'text']);
      expect(
        (last.content[0].content as Array<{ type: string }>).map((b) => b.type),
      ).toEqual(['text', 'image']);
      expect(last.content[1].text).toContain('is it the red one?');
    });

    it('takes nothing when the round asked a question', async () => {
      mockStream
        .mockReturnValueOnce(toolTurn('t-1'))
        .mockReturnValueOnce(answer());
      const queue = queueOf([{ id: 'q-1', text: 'wait' }]);

      await collect(
        input({
          queue,
          tools: [
            tool({
              handler: () =>
                Promise.resolve({ kind: 'question', questions: [] }),
            }),
          ],
        }),
      );

      expect(queue.take).not.toHaveBeenCalled();
      const sent = messagesOfCall(1);
      const last = sent[sent.length - 1] as {
        content: Array<{ type: string }>;
      };
      expect(last.content.map((b) => b.type)).toEqual(['tool_result']);
    });

    it('takes nothing on the last allowed round, where no model would read it', async () => {
      mockStream.mockReturnValueOnce(toolTurn('t-1'));
      const queue = queueOf([{ id: 'q-1', text: 'unread' }]);

      const events = await collect(input({ queue, maxTurns: 1 }));

      expect(queue.take).not.toHaveBeenCalled();
      expect(events.some((e) => e.type === 'queued_message_taken')).toBe(false);
    });

    it('a turn with no tool calls never touches the queue', async () => {
      mockStream.mockReturnValueOnce(answer());
      const queue = queueOf([{ id: 'q-1', text: 'x' }]);
      await collect(input({ queue }));
      expect(queue.take).not.toHaveBeenCalled();
    });
  });

  /**
   * A turn that stops with its own plan unfinished is sent back ONCE to
   * finish it (plan-continuation.ts). Production: Haiku drew a 3-step plan
   * for an Instagram post, wrote the caption in prose and asked "Would you
   * like me to adjust the tone?" — no post card.
   */
  describe('finishing the plan it drew', () => {
    const planTool = createPlanTools()[0];
    const askUser = tool({
      name: 'ask_user',
      handler: () =>
        Promise.resolve({
          kind: 'question',
          shown: true,
          questions: [
            {
              header: 'Image',
              question: 'Photo or create?',
              options: ['Use my photo', 'Create one'],
              multiSelect: false,
            },
          ],
        }),
    });
    const steps = (...statuses: string[]) =>
      statuses.map((status, i) => ({
        id: `s${i}`,
        label: ['Create image', 'Write caption', 'Create post'][i],
        status,
      }));
    const planCall = (...statuses: string[]) =>
      scriptReply({
        content: [
          {
            type: 'tool_use',
            id: 'p-1',
            name: 'update_plan',
            input: { steps: steps(...statuses) },
          },
        ],
      });
    const prose = (text: string) =>
      scriptReply({
        deltas: [{ type: 'text_delta', text }],
        content: [{ type: 'text', text }],
      });
    const run = (over: Partial<AgentRunInput> = {}) =>
      collect(
        input({
          ctx: { userId: 'u-1', workspaceId: 'w-1', turn: { tainted: false } },
          tools: [planTool, askUser, tool()],
          ...over,
        }),
      );

    it('sends an unfinished plan back once, then lets it stop', async () => {
      mockStream
        .mockReturnValueOnce(planCall('done', 'pending', 'pending'))
        .mockReturnValueOnce(prose('Caption... Would you like changes?'))
        // Still unfinished after the nudge: it is NOT sent back again.
        .mockReturnValueOnce(prose('Done.'));

      const events = await run();

      expect(mockStream).toHaveBeenCalledTimes(3);
      expect(events.filter((e) => e.type === 'continuation')).toHaveLength(1);
      expect(events[events.length - 1].type).toBe('done');

      // The nudge reaches the model as a user message after its reply...
      const third = messagesOfCall(2);
      const nudge = third[third.length - 1] as {
        role: string;
        content: Array<{ type: string; text: string }>;
      };
      expect(nudge.role).toBe('user');
      expect(nudge.content[0].text).toContain(
        '"Write caption", "Create post" are not done',
      );
      expect(third[third.length - 2]).toMatchObject({ role: 'assistant' });
      // ...and never reaches the user: no event carries it.
      expect(JSON.stringify(events)).not.toContain('Your plan is not finished');
    });

    it('the continuation event comes before the text that finishes the task', async () => {
      mockStream
        .mockReturnValueOnce(planCall('done', 'pending', 'pending'))
        .mockReturnValueOnce(prose('Want changes?'))
        .mockReturnValueOnce(prose('Saved the draft.'));

      const types = (await run()).map((e) =>
        e.type === 'text_delta' ? `text:${e.text}` : e.type,
      );
      expect(types.indexOf('continuation')).toBeGreaterThan(
        types.indexOf('text:Want changes?'),
      );
      expect(types.indexOf('text:Saved the draft.')).toBeGreaterThan(
        types.indexOf('continuation'),
      );
    });

    it('does not send back a plan waiting at a checkpoint (a blocked step)', async () => {
      mockStream
        .mockReturnValueOnce(planCall('done', 'blocked', 'pending'))
        .mockReturnValueOnce(prose('Pick one.'));
      const events = await run();
      expect(mockStream).toHaveBeenCalledTimes(2);
      expect(events.some((e) => e.type === 'continuation')).toBe(false);
    });

    it('does not send back a turn that asked the user (ask_user / confirm card)', async () => {
      mockStream
        .mockReturnValueOnce(planCall('active', 'pending', 'pending'))
        .mockReturnValueOnce(
          scriptReply({
            content: [
              { type: 'tool_use', id: 'a-1', name: 'ask_user', input: {} },
            ],
          }),
        )
        .mockReturnValueOnce(prose(''));
      const events = await run();
      expect(mockStream).toHaveBeenCalledTimes(3);
      expect(events.some((e) => e.type === 'continuation')).toBe(false);
    });

    it('a pick grid with the plan not blocked: sent back once to block the step', async () => {
      const grid = tool({
        name: 'generate_images',
        handler: () =>
          Promise.resolve({
            kind: 'generated_images',
            ok: true,
            selectable: true,
            items: [{ index: 0, prompt: 'cake', ok: true }],
          }),
      });
      mockStream
        .mockReturnValueOnce(planCall('done', 'active', 'pending'))
        .mockReturnValueOnce(
          scriptReply({
            content: [
              {
                type: 'tool_use',
                id: 'g-1',
                name: 'generate_images',
                input: {},
              },
            ],
          }),
        )
        .mockReturnValueOnce(prose('Pick one.'))
        .mockReturnValueOnce(planCall('done', 'blocked', 'pending'))
        .mockReturnValueOnce(prose(''));

      const events = await run({ tools: [planTool, grid] });

      expect(mockStream).toHaveBeenCalledTimes(5);
      expect(events.filter((e) => e.type === 'continuation')).toHaveLength(1);
      // The nudge is in the transcript the model read next (the array is
      // shared across calls, so look it up rather than by position).
      expect(JSON.stringify(messagesOfCall(3))).toContain(
        '\\"Write caption\\" blocked with the note \\"Waiting for your pick\\"',
      );
    });

    it('after a question in a long task, a further tool is turned away, unrun', async () => {
      const compose = jest.fn(() =>
        Promise.resolve({ kind: 'post', ok: true }),
      );
      mockStream
        .mockReturnValueOnce(planCall('active', 'pending', 'pending'))
        .mockReturnValueOnce(
          scriptReply({
            content: [
              { type: 'tool_use', id: 'a-1', name: 'ask_user', input: {} },
              { type: 'tool_use', id: 'c-1', name: 'list_posts', input: {} },
            ],
          }),
        )
        .mockReturnValueOnce(prose(''));

      const events = await run({
        tools: [planTool, askUser, tool({ handler: compose })],
      });

      expect(compose).not.toHaveBeenCalled();
      const refused = events.find(
        (e) => e.type === 'tool_result' && e.id === 'c-1',
      );
      expect(textOf(refused)).toContain('"refused":true');
      expect(textOf(refused)).toContain('you asked the user a question');
    });

    it('does not send back a finished plan', async () => {
      mockStream
        .mockReturnValueOnce(planCall('done', 'done', 'done'))
        .mockReturnValueOnce(prose('All set.'));
      await run();
      expect(mockStream).toHaveBeenCalledTimes(2);
    });

    it('does not send back a turn that drew no plan', async () => {
      mockStream.mockReturnValueOnce(prose('Two posts.'));
      await run();
      expect(mockStream).toHaveBeenCalledTimes(1);
    });

    it('does not send back a turn whose last tool failed', async () => {
      const failing = tool({
        name: 'generate_image',
        handler: () => Promise.reject(new Error('provider down')),
      });
      mockStream
        .mockReturnValueOnce(planCall('active', 'pending', 'pending'))
        .mockReturnValueOnce(
          scriptReply({
            content: [
              {
                type: 'tool_use',
                id: 'g-1',
                name: 'generate_image',
                input: {},
              },
            ],
          }),
        )
        .mockReturnValueOnce(prose('The image failed.'));
      await run({ tools: [planTool, failing] });
      expect(mockStream).toHaveBeenCalledTimes(3);
    });

    it('does not send back on the last allowed round', async () => {
      mockStream
        .mockReturnValueOnce(planCall('done', 'pending', 'pending'))
        .mockReturnValueOnce(prose('Caption...'));
      const events = await run({ maxTurns: 2 });
      expect(mockStream).toHaveBeenCalledTimes(2);
      // No round left for the model to read a nudge in, so none is sent.
      expect(events.some((e) => e.type === 'continuation')).toBe(false);
      expect(events[events.length - 1].type).toBe('done');
    });

    it('does not send back a stopped turn', async () => {
      const abortController = new AbortController();
      mockStream
        .mockReturnValueOnce(planCall('done', 'pending', 'pending'))
        .mockImplementationOnce(() => {
          abortController.abort();
          return prose('Caption...');
        });
      await run({ abortController });
      expect(mockStream).toHaveBeenCalledTimes(2);
    });
  });
});
