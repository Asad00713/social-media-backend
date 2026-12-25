import { NotFoundException } from '@nestjs/common';
import {
  roleCan,
  type Capability,
  type WorkspaceRole,
} from '../../workspace-members/role-capabilities';
import { MaestroService } from './maestro.service';
import type { QueueVerdict, TriageInput } from './queued-message-triage';
import type {
  AgentEvent,
  ToolContext,
  TurnMessageQueue,
} from '../maestro.types';

/**
 * The whole frontend activity row is built on the order and shape of the
 * events `streamMessage` yields, and none of it was covered. These tests drive
 * the generator through a fake runtime, so any scenario can be scripted without
 * the SDK, the network, or an API key.
 */

const CONVERSATION_ID = 'conv-1';
const USER_ID = 'user-1';
/** The id of the assistant row a turn opens for itself. */
const TURN_ID = 'turn-1';
const WORKSPACE_ID = 'ws-1';

type Emitted = { event: string; data: Record<string, unknown> };

/** Drain the generator so ordering can be asserted directly. */
async function collect(
  gen: AsyncGenerator<unknown, void, unknown>,
): Promise<Emitted[]> {
  const out: Emitted[] = [];
  for await (const ev of gen) out.push(ev as Emitted);
  return out;
}

/** Every `message_stream` token concatenated — what the reader actually sees. */
function streamedText(events: Emitted[]): string {
  return events
    .filter((e) => e.event === 'message_stream')
    .map((e) => e.data.token as string)
    .join('');
}

function names(events: Emitted[]): string[] {
  return events.map((e) => e.event);
}

function textDeltas(...chunks: string[]): AgentEvent[] {
  return chunks.map((text) => ({ type: 'text_delta', text }) as AgentEvent);
}

/** Split a string into fixed-size chunks, to script a choppy stream. */
function chunked(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

const DONE_EVENT = {
  type: 'done',
  usage: { inputTokens: 500, outputTokens: 500, costUsd: 0.01 },
} as AgentEvent;

/** What the fake runtime records of each run input. */
interface RunInputSeen {
  systemPrompt: string | string[];
  ctx?: {
    role?: string;
    email?: string;
    surface?: string;
    approved?: boolean;
    turn?: { tainted: boolean; priorPlan?: unknown };
  };
  tools?: { name: string }[];
  history?: { role: string; content: string }[];
  queue?: TurnMessageQueue;
}

interface Harness {
  service: MaestroService;
  setMessageMetadata: jest.Mock<Promise<void>, unknown[]>;
  /** Typed so `.mock.calls` indexes without falling back to `any`. */
  addMessage: jest.Mock<Promise<{ id: string }>, unknown[]>;
  /** The turn row is opened up front and FINISHED through these two. */
  updateMessage: jest.Mock<Promise<void>, unknown[]>;
  deleteMessage: jest.Mock<Promise<void>, unknown[]>;
  recordUsage: jest.Mock<Promise<void>, unknown[]>;
  getDecryptedKey: jest.Mock<Promise<string | null>, unknown[]>;
  runInputs: RunInputSeen[];
  users: { getMaestroTone: jest.Mock };
  inbox: { sendDm: jest.Mock };
  /** The conversation list the history route reads. */
  listConversations: jest.Mock;
  /** The key store the settings routes reach. */
  keys: {
    getStatus: jest.Mock;
    setKey: jest.Mock;
    removeKey: jest.Mock;
    markOnboarded: jest.Mock;
  };
  /** The live-workspace load the key routes make after the capability check. */
  findDetail: jest.Mock;
}

function makeHarness(
  events: AgentEvent[],
  opts: {
    byokKey?: string | null;
    budgetExceeded?: boolean;
    /** Extra messages visible to the approval path. */
    messages?: unknown[];
    /** The tone stored on the user row; omit to leave the lookup unstubbed. */
    tone?: 'simple' | 'professional' | 'detailed';
    /** Stands in for the Slack connection the approved tool resolves. */
    slackConn?: unknown;
    /**
     * The role the caller holds. 'viewer' may not start a turn, 'removed' is
     * no longer in the workspace at all; default is a member.
     */
    role?: 'viewer' | 'removed' | 'admin' | 'owner';
    /** A runtime of the test's own, given the run input (tools emit on its ctx). */
    script?: (input: {
      ctx: ToolContext;
      queue?: TurnMessageQueue;
    }) => AsyncIterable<AgentEvent>;
    /** Stands in for the Redis-backed message queue (MaestroQueueService). */
    messageQueue?: unknown;
    /** Stands in for the steer-or-separate judge (QueuedMessageTriageService). */
    queueTriage?: unknown;
  } = {},
): Harness {
  const runInputs: RunInputSeen[] = [];
  const runtime = {
    run: (input: RunInputSeen) => (
      runInputs.push(input),
      opts.script
        ? opts.script(
            input as unknown as { ctx: ToolContext; queue?: TurnMessageQueue },
          )
        : // eslint-disable-next-line @typescript-eslint/require-await -- scripted events, nothing to await
          (async function* () {
            for (const ev of events) yield ev;
          })()
    ),
  };
  // The service picks its runtime through the selector now (SDK or Messages
  // API). These tests are about what `streamMessage` does with the events,
  // which is identical either way, so both kinds resolve to the same fake.
  const runtimes = { forKind: () => runtime };

  // The assistant row gets a distinct id so a test can tell the turn row from
  // the user row it follows, and assert that `message_start` and
  // `message_complete` name the SAME one.
  const addMessage = jest
    .fn<Promise<{ id: string }>, unknown[]>()
    .mockImplementation((_conv: unknown, role: unknown) =>
      Promise.resolve({ id: role === 'assistant' ? TURN_ID : 'msg-saved' }),
    );
  const setMessageMetadata = jest
    .fn<Promise<void>, unknown[]>()
    .mockResolvedValue(undefined);
  const updateMessage = jest
    .fn<Promise<void>, unknown[]>()
    .mockResolvedValue(undefined);
  const deleteMessage = jest
    .fn<Promise<void>, unknown[]>()
    .mockResolvedValue(undefined);
  const listConversations = jest.fn().mockResolvedValue([]);
  const conversations = {
    list: listConversations,
    findById: jest.fn().mockResolvedValue({
      id: CONVERSATION_ID,
      userId: USER_ID,
      workspaceId: WORKSPACE_ID,
      title: 'Existing title',
    }),
    addMessage,
    updateTitle: jest.fn().mockResolvedValue(undefined),
    // One prior turn, so `isFirstTurn` is false and no title is generated.
    getRecentMessages: jest.fn().mockResolvedValue(
      opts.messages ?? [
        { role: 'user', content: 'earlier', metadata: null },
        { role: 'user', content: 'current', metadata: null },
      ],
    ),
    setMessageMetadata,
    updateMessage,
    deleteMessage,
  };

  const recordUsage = jest
    .fn<Promise<void>, unknown[]>()
    .mockResolvedValue(undefined);
  const tokens = {
    checkBudget: jest
      .fn()
      .mockResolvedValue({ exceeded: Boolean(opts.budgetExceeded) }),
    recordUsage,
    getUsage: jest.fn().mockResolvedValue({ used: 10, limit: 1000 }),
  };

  const getDecryptedKey = jest
    .fn<Promise<string | null>, unknown[]>()
    .mockResolvedValue(opts.byokKey ?? null);

  // Tool factories run at input-build time and only capture these. The fake
  // runtime never calls a handler, so most stay empty — but the APPROVAL path
  // invokes a real handler, so inbox/slack need just enough to answer it.
  const stub = {} as never;
  const inbox = {
    resolveWorkspaceChannelToken: jest
      .fn()
      .mockResolvedValue(opts.slackConn ?? null),
    sendDm: jest.fn().mockResolvedValue({ ok: true }),
  } as never;
  const slack = {
    listAllChannels: jest
      .fn()
      .mockResolvedValue({ channels: [{ id: 'C1', name: 'general' }] }),
    joinChannel: jest.fn().mockResolvedValue(undefined),
  } as never;
  const users = {
    getMaestroTone: jest.fn().mockResolvedValue(opts.tone ?? 'professional'),
    findOne: jest.fn().mockResolvedValue({ email: 'me@example.com' }),
  };
  const groq = { isReady: () => false } as never;
  // A viewer holds only the read capabilities (the real role map), so the turn
  // gate (posts:draft) refuses them. Someone removed from the workspace is
  // refused everything.
  const heldRole: WorkspaceRole | null =
    opts.role === 'removed'
      ? null
      : opts.role === 'viewer'
        ? 'GUEST'
        : opts.role === 'admin'
          ? 'ADMIN'
          : opts.role === 'owner'
            ? 'OWNER'
            : 'MEMBER';
  const access = {
    assertCan: jest.fn((_ws: string, _user: string, cap: Capability) =>
      heldRole && roleCan(heldRole, cap)
        ? Promise.resolve(heldRole)
        : Promise.reject(new NotFoundException('Not found')),
    ),
  } as never;
  const roles = { getRole: jest.fn().mockResolvedValue(heldRole) } as never;
  const keys = {
    getDecryptedKey,
    getStatus: jest.fn().mockResolvedValue({ hasOwnKey: false }),
    setKey: jest.fn().mockResolvedValue({ hasOwnKey: true }),
    removeKey: jest.fn().mockResolvedValue({ hasOwnKey: false }),
    markOnboarded: jest.fn().mockResolvedValue({ onboarded: true }),
  };
  const findDetail = jest.fn().mockResolvedValue({ id: WORKSPACE_ID });

  const service = new MaestroService(
    runtimes as never,
    conversations as never,
    users as never,
    { findDetail } as never, // workspaceService
    tokens as never,
    groq,
    stub, // pexels
    stub, // unsplash
    stub, // tavily
    stub, // discord
    slack,
    stub, // posts
    inbox,
    stub, // conversationPresenter
    stub, // conversationList
    stub, // conversationDetail
    stub, // r2
    keys as never,
    stub, // channels
    stub, // campaigns
    stub, // libraryItems
    stub, // libraryTemplates
    stub, // librarySnippets
    stub, // libraryLinks
    stub, // libraryCategories
    stub, // scheduledMessages
    stub, // drips
    roles,
    access,
    // parity phase 3: library, cloud import, brand, home, insights, reports
    stub, // libraryIngest
    stub, // libraryUsage
    stub, // libraryBin
    stub, // mediaSources
    stub, // brandVoice
    stub, // brandKit
    stub, // home
    stub, // firstWeek
    stub, // aiTokens
    stub, // insights
    stub, // audience
    stub, // reports
    stub, // insightsChannels
    stub, // subscriptions
    stub, // collab
    stub, // accountTools (parity phase 5)
    stub, // channelAdmin
    stub, // imageGeneration
    undefined, // toolFeatures
    undefined, // compose
    undefined, // inboxActions
    opts.messageQueue as never,
    opts.queueTriage as never,
  );

  jest
    .spyOn(service, 'getUsage')
    .mockResolvedValue({ used: 10, limit: 1000 } as never);

  return {
    service,
    addMessage,
    updateMessage,
    deleteMessage,
    recordUsage,
    getDecryptedKey,
    setMessageMetadata,
    runInputs,
    users,
    inbox: inbox as unknown as { sendDm: jest.Mock },
    listConversations,
    keys,
    findDetail,
  };
}

function run(
  h: Harness,
  signal?: AbortSignal,
  approval?: { messageId: string; option: string },
) {
  return collect(
    h.service.streamMessage(
      {
        conversationId: CONVERSATION_ID,
        userId: USER_ID,
        message: 'hi',
        ...(approval ? { approval } : {}),
      },
      signal ?? new AbortController().signal,
    ) as AsyncGenerator<unknown, void, unknown>,
  );
}

const CARD_ID = 'msg-card';
const YES = 'Yes, send it';

/** An assistant message holding an unresolved confirm card. */
function cardMessage(over: Record<string, unknown> = {}) {
  return {
    id: CARD_ID,
    role: 'assistant',
    content: null,
    metadata: {
      maestroQuestion: {
        questions: [
          {
            header: 'Confirm',
            question: 'Send "Hello" to #general on Slack?',
            options: [YES, 'No, cancel'],
            multiSelect: false,
          },
        ],
        pendingAction: {
          tool: 'send_slack_message',
          args: { channel: 'general', message: 'Hello' },
          yesLabel: YES,
        },
      },
      ...over,
    },
  };
}

describe('MaestroService.streamMessage', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    process.env.ANTHROPIC_API_KEY = 'sk-ant-platform-key';
    delete process.env.MAESTRO_AUTH_MODE;
    // The approval cases use a Slack card; Slack tools are off by default.
    process.env.MAESTRO_SLACK_TOOLS = 'true';
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  describe('event ordering', () => {
    it('runs thinking, then text, then completion, then done', async () => {
      const h = makeHarness([
        { type: 'thinking_delta', text: 'considering' } as AgentEvent,
        ...textDeltas('Hello there'),
        DONE_EVENT,
      ]);

      const events = await run(h);

      expect(names(events)).toEqual([
        // The turn announces its row before it says anything, so a client can
        // name the reply it is about to stream even if it never completes.
        'message_start',
        'thinking',
        'message_stream',
        'message_complete',
        'done',
      ]);
    });

    it('announces the turn id before any content, and completes the same id', async () => {
      // The whole point of the up-front row: `message_complete` is the only
      // event that used to carry an id, and it never arrives on a stop.
      const h = makeHarness([...textDeltas('Hello'), DONE_EVENT]);

      const events = await run(h);

      expect(events[0].event).toBe('message_start');
      const started = (events[0].data as { messageId: string }).messageId;
      const completed = events.find((e) => e.event === 'message_complete');
      expect((completed?.data as { messageId: string }).messageId).toBe(
        started,
      );
    });

    it('reports a tool call and its result before any answer text', async () => {
      const h = makeHarness([
        {
          type: 'tool_call',
          name: 'send_slack_message',
          input: {},
        } as AgentEvent,
        {
          type: 'tool_result',
          name: 'send_slack_message',
          output: [{ type: 'text', text: '{"sent":true}' }],
          isError: false,
        } as AgentEvent,
        ...textDeltas('Sent.'),
        DONE_EVENT,
      ]);

      const events = await run(h);
      const order = names(events);

      expect(order.indexOf('tool_executing')).toBeLessThan(
        order.indexOf('tool_result'),
      );
      expect(order.indexOf('tool_result')).toBeLessThan(
        order.indexOf('message_stream'),
      );
      expect(events.find((e) => e.event === 'tool_executing')?.data).toEqual({
        tool: 'send_slack_message',
        input: {},
        // Nothing was written before the call.
        textOffset: 0,
      });
    });

    it('always ends with done, after message_complete', async () => {
      const h = makeHarness([...textDeltas('Answer'), DONE_EVENT]);

      const events = await run(h);
      const order = names(events);

      expect(order[order.length - 1]).toBe('done');
      expect(order.indexOf('message_complete')).toBeLessThan(
        order.indexOf('done'),
      );
    });

    it('stops the stream dead on a runtime error', async () => {
      // Long enough to clear the marker-length tail hold-back, so some text
      // has genuinely been emitted before the error arrives.
      const h = makeHarness([
        ...textDeltas('A partial answer that was already streaming'),
        { type: 'error', message: 'model exploded' } as AgentEvent,
        // Nothing after an error may be emitted.
        ...textDeltas(' more'),
        DONE_EVENT,
      ]);

      const events = await run(h);

      expect(names(events)).toEqual([
        'message_start',
        'message_stream',
        'error',
      ]);
      expect(events[2].data).toEqual({ message: 'model exploded' });
    });

    it('emits no partial text when the error lands before the hold-back clears', async () => {
      // Under the marker length, so the tail hold-back is still holding it all
      // — the turn ends with the error and nothing visible.
      const h = makeHarness([
        ...textDeltas('short'),
        { type: 'error', message: 'model exploded' } as AgentEvent,
      ]);

      const events = await run(h);

      expect(names(events)).toEqual(['message_start', 'error']);
    });
  });

  describe('followups marker', () => {
    // The subtlest logic in the file: the marker separates the reply from its
    // suggestions, and a partial marker must never reach the reader.
    it('keeps the marker and everything after it out of the visible text', async () => {
      const h = makeHarness([
        ...textDeltas('The answer.__FOLLOWUPS__ one | two'),
        DONE_EVENT,
      ]);

      const events = await run(h);

      expect(streamedText(events)).toBe('The answer.');
      expect(streamedText(events)).not.toContain('__FOLLOWUPS__');
    });

    it('never leaks a marker split across two deltas', async () => {
      // This is why the loop holds back the tail: without it, `__FOLL` would
      // flash on screen before the rest of the marker arrived.
      const h = makeHarness([
        ...textDeltas('The answer.__FOLL', 'OWUPS__ one | two'),
        DONE_EVENT,
      ]);

      const events = await run(h);
      const visible = streamedText(events);

      expect(visible).toBe('The answer.');
      expect(visible).not.toContain('__FOLL');
    });

    it('leaks nothing even when the marker arrives one character at a time', async () => {
      const h = makeHarness([
        ...textDeltas('Answer.', ...'__FOLLOWUPS__ a | b'.split('')),
        DONE_EVENT,
      ]);

      const events = await run(h);
      const visible = streamedText(events);

      expect(visible).toBe('Answer.');
      // Not even a leading underscore of the marker may survive.
      expect(visible).not.toContain('_');
    });

    it('flushes the held-back tail when no marker ever arrives', async () => {
      // The tail hold-back must not silently truncate an ordinary reply.
      const full = 'A perfectly ordinary reply with no marker at all.';
      const h = makeHarness([...textDeltas(full), DONE_EVENT]);

      const events = await run(h);

      expect(streamedText(events)).toBe(full);
    });

    it('emits each character exactly once across many deltas', async () => {
      const full = 'Streamed in many small pieces, none duplicated.';
      const h = makeHarness([...textDeltas(...chunked(full, 3)), DONE_EVENT]);

      const events = await run(h);

      expect(streamedText(events)).toBe(full);
    });

    it('parses suggestions, strips bullets, and caps them at four', async () => {
      const h = makeHarness([
        ...textDeltas(
          'Done.__FOLLOWUPS__ - one | 2. two | three | four | five',
        ),
        DONE_EVENT,
      ]);

      const events = await run(h);
      const followups = events.find((e) => e.event === 'followups');

      expect(followups?.data.suggestions).toEqual([
        'one',
        'two',
        'three',
        'four',
      ]);
    });

    it('emits no followups event when there are none', async () => {
      const h = makeHarness([...textDeltas('Just an answer.'), DONE_EVENT]);

      const events = await run(h);

      expect(names(events)).not.toContain('followups');
    });

    it('a continuation drops a premature follow-ups line and starts a new paragraph', async () => {
      // The model stopped with its plan unfinished, follow-ups and all, and
      // was sent back to finish (plan-continuation.ts). Its first stop was
      // not its last word: the post it then made must be visible, and the
      // follow-ups are the ones it ends on.
      const h = makeHarness([
        ...textDeltas('Here is your caption.__FOLLOWUPS__ Use this | Redo'),
        { type: 'continuation' } as AgentEvent,
        ...textDeltas('Saved it as a draft.__FOLLOWUPS__ Schedule it | Edit'),
        DONE_EVENT,
      ]);

      const events = await run(h);

      expect(streamedText(events)).toBe(
        'Here is your caption.\n\nSaved it as a draft.',
      );
      expect(
        events.find((e) => e.event === 'followups')?.data.suggestions,
      ).toEqual(['Schedule it', 'Edit']);
      expect(
        events.find((e) => e.event === 'message_complete')?.data.content,
      ).toBe('Here is your caption.\n\nSaved it as a draft.');
    });

    it.each([
      ['waits on the user', true],
      ['does not wait', false],
    ])('a turn that %s: follow-ups', async (_name, waiting) => {
      // At a pick grid or a question card the card is the next step.
      const h = makeHarness([], {
        // eslint-disable-next-line @typescript-eslint/require-await -- scripted events, nothing to await
        script: async function* (input) {
          if (waiting) input.ctx.turn!.awaitingUser = true;
          yield* textDeltas('Pick one.__FOLLOWUPS__ Pick the first | Redo');
          yield DONE_EVENT;
        },
      });

      const events = await run(h);

      expect(streamedText(events)).toBe('Pick one.');
      expect(names(events).includes('followups')).toBe(!waiting);
    });

    it('persists only the display text, never the marker line', async () => {
      const h = makeHarness([
        ...textDeltas('Visible part.__FOLLOWUPS__ a | b'),
        DONE_EVENT,
      ]);

      const events = await run(h);
      const complete = events.find((e) => e.event === 'message_complete');

      expect(complete?.data.content).toBe('Visible part.');
      expect(h.updateMessage).toHaveBeenLastCalledWith(TURN_ID, {
        content: 'Visible part.',
        metadata: {
          maestroTurn: expect.objectContaining({ status: 'complete' }),
        },
        tokenCount: expect.any(Number),
      });
    });
  });

  describe('persistence', () => {
    /**
     * The metadata the turn wrote into its own row.
     *
     * The row is opened empty before the model runs and finished in place, so
     * what used to be the insert's 4th argument is now the update's `metadata`.
     */
    function savedMeta<T>(h: Harness): T | undefined {
      const calls = h.updateMessage.mock.calls.filter((c) => c[0] === TURN_ID);
      const last = calls[calls.length - 1];
      return (last?.[1] as { metadata?: T } | undefined)?.metadata;
    }

    it('reports the id the conversation store assigned', async () => {
      const h = makeHarness([...textDeltas('Saved.'), DONE_EVENT]);

      const events = await run(h);
      const complete = events.find((e) => e.event === 'message_complete');

      expect(complete?.data.messageId).toBe(TURN_ID);
    });

    it('still completes a turn that produced only media', async () => {
      // An image search with no prose must not vanish — the metadata is the
      // whole reply.
      const h = makeHarness([
        {
          type: 'tool_result',
          name: 'search_media',
          output: [
            {
              type: 'text',
              text: JSON.stringify({
                kind: 'media',
                items: [{ url: 'https://example.test/a.jpg' }],
                selectable: true,
                maxSelect: 1,
              }),
            },
          ],
          isError: false,
        } as AgentEvent,
        DONE_EVENT,
      ]);

      const events = await run(h);

      expect(names(events)).toContain('message_complete');
      const meta = savedMeta<{ maestroMedia: { items: unknown[] } }>(h);
      expect(meta?.maestroMedia.items).toHaveLength(1);
    });

    /** A compose_post result as the tool returns it: a post body inside refs. */
    const composed = {
      kind: 'refs',
      refs: [{ kind: 'post', id: 'p1', label: 'Launch' }],
      data: {
        kind: 'post',
        ok: true,
        action: 'drafted',
        post: { id: 'p1', status: 'draft' },
        preview: { intent: 'draft', proposal: { content: 'Launch' } },
      },
    };
    const postResult = (name: string, payload: Record<string, unknown>) =>
      ({
        type: 'tool_result',
        name,
        output: [{ type: 'text', text: JSON.stringify(payload) }],
        isError: false,
      }) as AgentEvent;

    it('keeps every post write of the turn, in order, so the card survives a reload', async () => {
      const h = makeHarness([
        postResult('compose_post', composed),
        postResult('manage_post', {
          kind: 'post',
          ok: true,
          action: 'deleted',
          postId: 'p1',
        }),
        // Neither a failure nor another tool's post payload is stored.
        postResult('compose_post', {
          kind: 'post',
          ok: false,
          message: 'No channel',
        }),
        postResult('list_posts', { kind: 'post', ok: true, action: 'list' }),
        ...textDeltas('Saved it.'),
        DONE_EVENT,
      ]);

      await run(h);

      const meta = savedMeta<{
        maestroPostResults: { tool: string; data: Record<string, unknown> }[];
      }>(h);
      expect(meta?.maestroPostResults).toEqual([
        { tool: 'compose_post', data: composed },
        {
          tool: 'manage_post',
          data: { kind: 'post', ok: true, action: 'deleted', postId: 'p1' },
        },
      ]);
    });

    it('keeps every generate_image result of the turn, so the picture survives a reload', async () => {
      const image = {
        url: 'https://cdn.example.com/ai.png',
        width: 896,
        height: 1120,
        libraryItemId: 'lib-1',
        model: 'flux-2-klein-9b',
        aspect: 'portrait',
      };
      const h = makeHarness([
        postResult('generate_image', {
          kind: 'generated_image',
          ok: true,
          image: { ...image, enhancedPrompt: 'SECRET PIPELINE PROMPT' },
          prompt: 'eid sale poster',
        }),
        postResult('generate_image', {
          kind: 'generated_image',
          ok: false,
          message: 'Not enough credits.',
          prompt: 'another one',
        }),
        // Another tool's lookalike payload is not a generated image.
        postResult('search_media', {
          kind: 'generated_image',
          ok: true,
          image,
          prompt: 'x',
        }),
        ...textDeltas('Here it is.'),
        DONE_EVENT,
      ]);

      await run(h);

      const meta = savedMeta<{ maestroGeneratedImages: unknown[] }>(h);
      expect(meta?.maestroGeneratedImages).toEqual([
        { prompt: 'eid sale poster', ok: true, image },
        { prompt: 'another one', ok: false, message: 'Not enough credits.' },
      ]);
      expect(JSON.stringify(meta)).not.toContain('SECRET PIPELINE PROMPT');
    });

    it('keeps every export_file and show_chart result, so the card and the chart survive a reload', async () => {
      const file = {
        name: 'december.xlsx',
        format: 'xlsx',
        mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        size: 6400,
        url: 'https://cdn.example.com/maestro-exports/ws/id/december.xlsx',
        rows: 31,
      };
      const chart = {
        type: 'kpi',
        title: 'This week',
        kpis: [{ label: 'Followers', value: 1200 }],
      };
      const h = makeHarness([
        postResult('export_file', { kind: 'file', ok: true, file }),
        postResult('export_file', {
          kind: 'file',
          ok: false,
          message: 'Too many rows',
        }),
        postResult('show_chart', { kind: 'chart', ok: true, chart }),
        postResult('show_chart', {
          kind: 'chart',
          ok: false,
          message: 'needs kpis',
        }),
        // A lookalike from another tool is not stored.
        postResult('search_media', { kind: 'file', ok: true, file }),
        DONE_EVENT,
      ]);

      await run(h);

      const meta = savedMeta<{
        maestroFiles: unknown[];
        maestroCharts: unknown[];
      }>(h);
      expect(meta?.maestroFiles).toEqual([file]);
      expect(meta?.maestroCharts).toEqual([chart]);
    });

    it('keeps every web source of the turn with its citation, each URL once', async () => {
      const src = (url: string, citation: number) => ({
        title: url,
        url,
        content: 'c',
        citation,
      });
      const h = makeHarness([
        postResult('web_search', {
          kind: 'web',
          query: 'a',
          results: [src('https://a', 1), src('https://b', 2)],
          images: [],
        }),
        postResult('web_search', {
          kind: 'web',
          query: 'b',
          results: [src('https://c', 3), src('https://a', 1)],
          images: [],
        }),
        ...textDeltas('Fact [1], other [3].'),
        DONE_EVENT,
      ]);

      await run(h);

      const meta = savedMeta<{
        maestroWeb: { url: string; citation: number }[];
      }>(h);
      expect(meta?.maestroWeb.map((w) => [w.url, w.citation])).toEqual([
        ['https://a', 1],
        ['https://b', 2],
        ['https://c', 3],
      ]);
    });

    it("restates a past reply's files to the model, so it can send one later", async () => {
      const h = makeHarness([DONE_EVENT], {
        messages: [
          {
            role: 'assistant',
            content: 'Here is your file.',
            metadata: {
              maestroFiles: [
                {
                  name: 'dec.pdf',
                  format: 'pdf',
                  mime: 'application/pdf',
                  size: 1,
                  url: 'https://cdn.example.com/maestro-exports/ws/id/dec.pdf',
                  rows: 3,
                },
              ],
            },
          },
          { role: 'user', content: 'current', metadata: null },
        ],
      });

      await run(h);

      const past = h.runInputs[0].history?.find((t) => t.role === 'assistant');
      expect(past?.content).toContain(
        'dec.pdf — https://cdn.example.com/maestro-exports/ws/id/dec.pdf',
      );
    });

    it('a running tool streams tool_progress over SSE, in order, and nothing after the turn', async () => {
      let late: ToolContext['emitProgress'];
      const h = makeHarness([], {
        async *script({ ctx }) {
          yield {
            type: 'tool_call',
            id: 'c1',
            name: 'generate_images',
            input: {},
          } as AgentEvent;
          // The tool runs: the runtime is paused, the tool emits.
          ctx.emitProgress?.({
            tool: 'generate_images',
            items: [{ index: 0, status: 'queued' }],
          });
          await new Promise((r) => setTimeout(r, 5));
          ctx.emitProgress?.({
            tool: 'generate_images',
            items: [{ index: 0, status: 'done' }],
          });
          late = ctx.emitProgress;
          yield postResult('generate_images', {
            kind: 'generated_images',
            ok: true,
            items: [
              {
                index: 0,
                prompt: 'a',
                ok: true,
                image: { url: 'https://c/1.png' },
              },
            ],
          });
          yield* textDeltas('Made it.');
          yield DONE_EVENT;
        },
      });

      const events = await run(h);
      late?.({ tool: 'generate_images', items: [] });

      expect(names(events).filter((n) => n.startsWith('tool_'))).toEqual([
        'tool_executing',
        'tool_progress',
        'tool_progress',
        'tool_result',
      ]);
      const progress = events.filter((e) => e.event === 'tool_progress');
      expect(progress.map((e) => e.data)).toEqual([
        { tool: 'generate_images', items: [{ index: 0, status: 'queued' }] },
        { tool: 'generate_images', items: [{ index: 0, status: 'done' }] },
      ]);
      // Live only: the progress is not stored; the final batch is.
      const meta = savedMeta<Record<string, unknown>>(h);
      expect(JSON.stringify(meta)).not.toContain('queued');
      expect(meta?.maestroGeneratedImageBatches).toEqual([
        {
          items: [
            {
              index: 0,
              prompt: 'a',
              ok: true,
              image: {
                url: 'https://c/1.png',
                width: 0,
                height: 0,
                libraryItemId: '',
                model: '',
                aspect: '',
              },
            },
          ],
        },
      ]);
    });

    it('stores a confirm card with its gate flags, so a reload reads the same', async () => {
      const card = {
        kind: 'question',
        shown: true,
        questions: [
          {
            header: 'Confirm',
            question: 'Delete the post?',
            options: ['Yes, delete it', 'No, cancel'],
            multiSelect: false,
          },
        ],
        instruction: 'stop',
        pendingAction: {
          tool: 'manage_post',
          args: { action: 'delete', postId: 'p1' },
          yesLabel: 'Yes, delete it',
        },
        alwaysConfirm: true,
        tainted: true,
        approval: 'web-only',
      };
      const h = makeHarness([postResult('manage_post', card), DONE_EVENT]);

      await run(h);

      const meta = savedMeta<{ maestroQuestion: Record<string, unknown> }>(h);
      expect(meta?.maestroQuestion).toMatchObject({
        pendingAction: card.pendingAction,
        alwaysConfirm: true,
        tainted: true,
        approval: 'web-only',
      });
    });

    it('drops a confirm card flag of the wrong shape', async () => {
      const h = makeHarness([
        postResult('manage_post', {
          kind: 'question',
          questions: [
            { header: 'Confirm', question: 'Go?', options: ['Yes', 'No'] },
          ],
          alwaysConfirm: 'yes',
          tainted: 1,
          approval: 'anything',
        }),
        DONE_EVENT,
      ]);

      await run(h);

      const meta = savedMeta<{ maestroQuestion: Record<string, unknown> }>(h);
      expect(meta?.maestroQuestion).toBeDefined();
      expect(meta?.maestroQuestion).not.toHaveProperty('alwaysConfirm');
      expect(meta?.maestroQuestion).not.toHaveProperty('tainted');
      expect(meta?.maestroQuestion).not.toHaveProperty('approval');
    });

    it('still completes a turn whose only output is a post write', async () => {
      const h = makeHarness([postResult('compose_post', composed), DONE_EVENT]);

      const events = await run(h);

      expect(names(events)).toContain('message_complete');
      expect(h.deleteMessage).not.toHaveBeenCalled();
    });

    it('an approved post write stores its result on the reply too', async () => {
      const h = makeHarness([DONE_EVENT]);
      const approval = (
        h.service as unknown as {
          completeApprovalTurn(p: unknown): AsyncGenerator<unknown>;
        }
      ).completeApprovalTurn({
        conversationId: CONVERSATION_ID,
        outcome: { approved: true, tool: 'compose_post', result: composed },
        model: 'm',
        userId: USER_ID,
        ctx: { workspaceId: WORKSPACE_ID, userId: USER_ID },
        isByok: false,
      });
      await collect(approval as AsyncGenerator<unknown, void, unknown>);

      const reply = h.addMessage.mock.calls.find((c) => c[1] === 'assistant');
      expect(reply?.[3]).toEqual({
        maestroPostResults: [{ tool: 'compose_post', data: composed }],
      });
    });

    /**
     * A navigation leaves no trace on screen: the page simply changes. The
     * record of it lives only in the saved message, so these are the cases
     * where "the app moved and nobody can tell why" comes back.
     */
    const navResult = (payload: Record<string, unknown>) =>
      ({
        type: 'tool_result',
        name: 'navigate_to',
        output: [{ type: 'text', text: JSON.stringify(payload) }],
        isError: false,
      }) as AgentEvent;

    it('records where the turn sent the user', async () => {
      const h = makeHarness([
        navResult({
          kind: 'navigate',
          ok: true,
          destination: 'settings-profile',
          reason: 'to change your picture',
        }),
        ...textDeltas('Opened it.'),
        DONE_EVENT,
      ]);

      await run(h);

      const meta = savedMeta<{
        maestroNavigated: { destination: string; reason?: string };
      }>(h);
      expect(meta?.maestroNavigated).toEqual({
        destination: 'settings-profile',
        reason: 'to change your picture',
      });
    });

    it('stores a destination name, never a URL', async () => {
      // Routes belong to the frontend. A path saved here would outlive the
      // build that knew it and send someone to a page that moved.
      const h = makeHarness([
        navResult({ kind: 'navigate', ok: true, destination: 'inbox' }),
        ...textDeltas('Here.'),
        DONE_EVENT,
      ]);

      await run(h);

      const meta = savedMeta(h);
      expect(JSON.stringify(meta)).not.toContain('/w/');
      expect(JSON.stringify(meta)).not.toContain('http');
    });

    it('keeps only the last of several navigations', async () => {
      // The user ends up at the second one. Recording the first would point
      // the record at a page they merely passed through.
      const h = makeHarness([
        navResult({ kind: 'navigate', ok: true, destination: 'planner' }),
        navResult({ kind: 'navigate', ok: true, destination: 'inbox' }),
        ...textDeltas('Done.'),
        DONE_EVENT,
      ]);

      await run(h);

      const meta = savedMeta<{ maestroNavigated: { destination: string } }>(h);
      expect(meta?.maestroNavigated.destination).toBe('inbox');
    });

    it('records nothing when the navigation was refused', async () => {
      // Nothing moved, so a record of a move would be a lie. The name is
      // deliberately present and valid-looking: a refusal that carried no
      // destination at all would be rejected by the type check anyway, and
      // would not exercise the `ok` guard this test exists for.
      const h = makeHarness([
        navResult({
          kind: 'navigate',
          ok: false,
          destination: 'settings-billing',
          error: 'refused',
        }),
        ...textDeltas('I could not open that.'),
        DONE_EVENT,
      ]);

      await run(h);

      const meta = savedMeta<{ maestroNavigated?: unknown }>(h);
      expect(meta?.maestroNavigated).toBeUndefined();
    });

    it('still completes a turn that only navigated', async () => {
      // If the model moves the page and says nothing, dropping the message
      // would erase the navigation with it.
      const h = makeHarness([
        navResult({ kind: 'navigate', ok: true, destination: 'drafts' }),
        DONE_EVENT,
      ]);

      const events = await run(h);

      expect(names(events)).toContain('message_complete');
      const meta = savedMeta<{ maestroNavigated: { destination: string } }>(h);
      expect(meta?.maestroNavigated.destination).toBe('drafts');
    });

    it('saves nothing extra when the turn produced no output at all', async () => {
      const h = makeHarness([DONE_EVENT]);

      const events = await run(h);

      // The turn opened a row for itself and then had nothing to put in it,
      // so that row is removed rather than left as an empty bubble.
      expect(h.updateMessage).not.toHaveBeenCalled();
      expect(h.deleteMessage).toHaveBeenCalledWith(TURN_ID);
      expect(names(events)).not.toContain('message_complete');
      expect(names(events)).toContain('done');
    });

    it.each(['whatsapp', 'telegram'] as const)(
      'a headless turn from %s stamps that source on the user message (the web-chat icon)',
      async (source) => {
        const h = makeHarness([...textDeltas('Hi.'), DONE_EVENT]);

        await h.service.runHeadlessTurn({
          conversationId: CONVERSATION_ID,
          userId: USER_ID,
          message: 'hello from my phone',
          sourceChannel: source,
        });

        const user = h.addMessage.mock.calls.find((c) => c[1] === 'user');
        expect(user?.[2]).toBe('hello from my phone');
        expect(user?.[3]).toEqual({ maestroSource: source });
      },
    );

    it('a web turn carries no source', async () => {
      const h = makeHarness([...textDeltas('Hi.'), DONE_EVENT]);
      await run(h);
      const user = h.addMessage.mock.calls.find((c) => c[1] === 'user');
      expect(user?.[3]).toBeUndefined();
    });

    it('leaves exactly one assistant row for a completed turn', async () => {
      // The row is opened up front and finished in place. Inserting the reply
      // separately — as it once did — would leave the opened row behind empty.
      const h = makeHarness([...textDeltas('One row only.'), DONE_EVENT]);

      await run(h);

      const inserts = h.addMessage.mock.calls.filter(
        (c) => c[1] === 'assistant',
      );
      expect(inserts).toHaveLength(1);
      expect(inserts[0][2]).toBeNull();
      expect(h.deleteMessage).not.toHaveBeenCalled();
    });

    it('opens the turn row as running and closes it as complete', async () => {
      // The status is what a sweeper reads to tell an abandoned turn from a
      // finished one — a crash never reaches the `finally` that would close it.
      const h = makeHarness([...textDeltas('Done.'), DONE_EVENT]);

      await run(h);

      const opened = h.addMessage.mock.calls.find((c) => c[1] === 'assistant');
      expect(opened?.[3]).toMatchObject({
        maestroTurn: { status: 'running' },
      });
      const closed = savedMeta<{ maestroTurn: { status: string } }>(h);
      expect(closed?.maestroTurn.status).toBe('complete');
      expect(closed?.maestroTurn).toHaveProperty('endedAt');
    });

    it('closes the row as failed when the model errors out', async () => {
      // A failed turn used to leave nothing at all. Now its row exists, so it
      // must be closed here rather than left `running` for the sweeper.
      const h = makeHarness([
        ...textDeltas('A partial answer that was already streaming'),
        { type: 'error', message: 'model exploded' } as AgentEvent,
      ]);

      await run(h);

      const closed = savedMeta<{
        maestroTurn: { status: string };
        maestroStopped?: boolean;
      }>(h);
      expect(closed?.maestroTurn.status).toBe('failed');
      // Not a stop: the user did not interrupt this, so the panel must not
      // draw it as an answer they cut short.
      expect(closed?.maestroStopped).toBeUndefined();
    });
  });

  describe('metering', () => {
    it('converts agent tokens to user tokens at 100:1, rounding up', async () => {
      const h = makeHarness([...textDeltas('Hi'), DONE_EVENT]);

      await run(h);

      // 500 in + 500 out = 1000 real → 10 user tokens.
      expect(h.recordUsage).toHaveBeenCalledWith(
        WORKSPACE_ID,
        USER_ID,
        10,
        'maestro_chat',
        expect.any(Object),
        { billable: true },
      );
    });

    it('never bills zero for a tiny turn', async () => {
      const h = makeHarness([
        ...textDeltas('ok'),
        {
          type: 'done',
          usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
        } as AgentEvent,
      ]);

      await run(h);

      expect(h.recordUsage.mock.calls[0][2]).toBe(1);
    });

    // A regression here silently double-charges: the workspace already paid
    // Anthropic directly with its own key.
    it('logs a BYOK turn without billing it', async () => {
      const h = makeHarness([...textDeltas('Hi'), DONE_EVENT], {
        byokKey: 'sk-ant-workspace-key',
      });

      await run(h);

      expect(h.recordUsage).toHaveBeenCalledWith(
        WORKSPACE_ID,
        USER_ID,
        expect.any(Number),
        'maestro_chat',
        expect.any(Object),
        { billable: false },
      );
    });

    it('lets a BYOK workspace keep working past its plan allowance', async () => {
      const h = makeHarness([...textDeltas('Hi'), DONE_EVENT], {
        byokKey: 'sk-ant-workspace-key',
        budgetExceeded: true,
      });

      const events = await run(h);

      expect(names(events)).not.toContain('error');
      expect(names(events)).toContain('message_complete');
    });

    it('blocks a platform-key workspace that is out of tokens', async () => {
      const h = makeHarness([...textDeltas('Hi'), DONE_EVENT], {
        budgetExceeded: true,
      });

      const events = await run(h);

      expect(names(events)).toEqual(['error']);
      // The turn is refused before anything is persisted.
      expect(h.addMessage).not.toHaveBeenCalled();
    });
  });

  describe('membership', () => {
    // Owning the conversation is not enough: its workspace may have removed
    // the caller since it was created.
    it('refuses a turn once the caller has left the workspace, and saves nothing', async () => {
      const h = makeHarness([...textDeltas('should not run'), DONE_EVENT], {
        role: 'removed',
      });

      const events = await run(h);

      expect(names(events)).toEqual(['error']);
      expect(events[0].data.message).toContain('no longer a member');
      expect(h.addMessage).not.toHaveBeenCalled();
    });

    it('a viewer (GUEST) cannot start a Maestro turn, and nothing is saved', async () => {
      const h = makeHarness([...textDeltas('should not run'), DONE_EVENT], {
        role: 'viewer',
      });

      const events = await run(h);

      expect(names(events)).toEqual(['error']);
      expect(h.addMessage).not.toHaveBeenCalled();
    });

    it('a member can start a Maestro turn', async () => {
      const h = makeHarness([...textDeltas('Hi'), DONE_EVENT]);

      const events = await run(h);

      expect(names(events)).not.toContain('error');
    });

    it('puts the workspace role, email, surface and a fresh turn on ctx', async () => {
      const h = makeHarness([...textDeltas('Hi'), DONE_EVENT], {
        role: 'admin',
      });

      await run(h);

      // The role is the one the membership check resolved — tools applying
      // ownership rules read it from here.
      expect(h.runInputs[0].ctx).toMatchObject({
        role: 'ADMIN',
        email: 'me@example.com',
        surface: 'web',
        turn: { tainted: false },
      });
      // Only the approval path may set it.
      expect(h.runInputs[0].ctx?.approved).toBeUndefined();
    });

    it('refuses an approval once the caller has left the workspace, and runs nothing', async () => {
      const h = makeHarness([DONE_EVENT], {
        messages: [cardMessage()],
        slackConn: { accessToken: 'tok', channelId: 'ch-1' },
        role: 'removed',
      });

      const events = await run(h, undefined, {
        messageId: CARD_ID,
        option: YES,
      });

      expect(names(events)).toEqual(['error']);
      expect(h.inbox.sendDm).not.toHaveBeenCalled();
    });
  });

  describe('the role copy', () => {
    it('a viewer (GUEST) is told their role cannot use Maestro, not that they left', async () => {
      const h = makeHarness([...textDeltas('should not run'), DONE_EVENT], {
        role: 'viewer',
      });

      const events = await run(h);

      expect(names(events)).toEqual(['error']);
      expect(events[0].data.message).toBe(
        "Your role can't use Maestro in this workspace.",
      );
      expect(h.addMessage).not.toHaveBeenCalled();
    });

    it("a removed user's turn still says they are no longer a member", async () => {
      const h = makeHarness([...textDeltas('should not run'), DONE_EVENT], {
        role: 'removed',
      });

      const events = await run(h);

      expect(events[0].data.message).toBe(
        "You're no longer a member of this workspace.",
      );
    });
  });

  describe('history and the key', () => {
    it.each(['owner', 'admin', 'member'] as const)(
      "listConversations returns only the caller's own conversations (%s)",
      async (role) => {
        const h = makeHarness([DONE_EVENT], {
          role: role === 'member' ? undefined : role,
        });

        await h.service.listConversations(USER_ID, WORKSPACE_ID);

        expect(h.listConversations).toHaveBeenCalledWith(USER_ID, WORKSPACE_ID);
      },
    );

    it('an ADMIN cannot read or set the workspace key (404, as assertCan answers)', async () => {
      const h = makeHarness([DONE_EVENT], { role: 'admin' });

      await expect(
        h.service.getKeyStatus(USER_ID, WORKSPACE_ID),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        h.service.setOwnKey(USER_ID, WORKSPACE_ID, 'sk-ant-x'),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        h.service.removeOwnKey(USER_ID, WORKSPACE_ID),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        h.service.completeOnboarding(USER_ID, WORKSPACE_ID),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(h.keys.getStatus).not.toHaveBeenCalled();
      expect(h.keys.setKey).not.toHaveBeenCalled();
      expect(h.keys.removeKey).not.toHaveBeenCalled();
      expect(h.keys.markOnboarded).not.toHaveBeenCalled();
    });

    it('the OWNER can read, set and remove the key and finish onboarding', async () => {
      const h = makeHarness([DONE_EVENT], { role: 'owner' });

      await h.service.getKeyStatus(USER_ID, WORKSPACE_ID);
      await h.service.setOwnKey(USER_ID, WORKSPACE_ID, 'sk-ant-x');
      await h.service.removeOwnKey(USER_ID, WORKSPACE_ID);
      await h.service.completeOnboarding(USER_ID, WORKSPACE_ID);

      expect(h.keys.getStatus).toHaveBeenCalledWith(WORKSPACE_ID);
      expect(h.keys.setKey).toHaveBeenCalledWith(WORKSPACE_ID, 'sk-ant-x');
      expect(h.keys.removeKey).toHaveBeenCalledWith(WORKSPACE_ID);
      expect(h.keys.markOnboarded).toHaveBeenCalledWith(WORKSPACE_ID);
    });

    it('the key routes load the live workspace by id, not by owner', async () => {
      const h = makeHarness([DONE_EVENT], { role: 'owner' });

      await h.service.getKeyStatus(USER_ID, WORKSPACE_ID);

      expect(h.findDetail).toHaveBeenCalledWith(WORKSPACE_ID);
    });
  });

  describe('auth failure', () => {
    it('reports a clean error and saves nothing when no key is configured', async () => {
      delete process.env.ANTHROPIC_API_KEY;
      const h = makeHarness([...textDeltas('Hi'), DONE_EVENT]);

      const events = await run(h);

      expect(names(events)).toEqual(['error']);
      expect(events[0].data.message).toContain("isn't configured");
      // The whole point of resolving auth first: no orphan user turn.
      expect(h.addMessage).not.toHaveBeenCalled();
    });
  });

  describe('slack tools', () => {
    it('are not offered unless MAESTRO_SLACK_TOOLS is on', async () => {
      delete process.env.MAESTRO_SLACK_TOOLS;
      const h = makeHarness([...textDeltas('Hi'), DONE_EVENT]);

      await run(h);

      const offered = (h.runInputs[0].tools ?? []).map((t) => t.name);
      expect(offered).toContain('send_discord_message');
      expect(offered.filter((n) => n.includes('slack'))).toEqual([]);
    });
  });

  describe('approval', () => {
    // The bug this whole path exists for: the model used to receive the
    // approval as chat text, and would produce a SECOND confirm card for an
    // action the user had already approved.
    it('performs the action itself, with no model turn at all', async () => {
      const h = makeHarness([...textDeltas('should not run'), DONE_EVENT], {
        messages: [cardMessage()],
        slackConn: { accessToken: 'tok', channelId: 'ch-1' },
      });

      const events = await run(h, undefined, {
        messageId: CARD_ID,
        option: YES,
      });
      const order = names(events);

      expect(order).toContain('tool_executing');
      expect(order[order.length - 1]).toBe('done');
      // The scripted runtime text never appears — the model was not consulted.
      expect(streamedText(events)).not.toContain('should not run');
    });

    it('refuses an approved send when the caller is only a viewer, and sends nothing', async () => {
      const h = makeHarness([DONE_EVENT], {
        messages: [cardMessage()],
        slackConn: { accessToken: 'tok', channelId: 'ch-1' },
        role: 'viewer',
      });

      const events = await run(h, undefined, {
        messageId: CARD_ID,
        option: YES,
      });

      // A viewer is stopped at the turn gate (posts:draft), before the
      // approval runs anything.
      expect(names(events)).toEqual(['error']);
      expect(h.inbox.sendDm).not.toHaveBeenCalled();
    });

    it('emits no second confirm card', async () => {
      const h = makeHarness([DONE_EVENT], {
        messages: [cardMessage()],
        slackConn: { accessToken: 'tok', channelId: 'ch-1' },
      });

      const events = await run(h, undefined, {
        messageId: CARD_ID,
        option: YES,
      });

      const cards = events.filter(
        (e) =>
          e.event === 'tool_result' &&
          JSON.stringify(e.data).includes('"kind":"question"'),
      );
      expect(cards).toHaveLength(0);
    });

    it('marks the card resolved so the approval cannot be replayed', async () => {
      const h = makeHarness([DONE_EVENT], {
        messages: [cardMessage()],
        slackConn: { accessToken: 'tok', channelId: 'ch-1' },
      });

      await run(h, undefined, { messageId: CARD_ID, option: YES });

      const [, meta] = h.setMessageMetadata.mock.calls[0] as [
        string,
        { maestroResolved?: { approved?: boolean } },
      ];
      expect(meta.maestroResolved?.approved).toBe(true);
    });

    it('runs nothing when the user cancels', async () => {
      const h = makeHarness([DONE_EVENT], {
        messages: [cardMessage()],
        slackConn: { accessToken: 'tok', channelId: 'ch-1' },
      });

      const events = await run(h, undefined, {
        messageId: CARD_ID,
        option: 'No, cancel',
      });

      expect(names(events)).not.toContain('tool_executing');
      expect(names(events)).toContain('message_complete');
    });

    it('refuses an approval that was already resolved', async () => {
      // Replaying an approval must not send a second message.
      const h = makeHarness([...textDeltas('normal turn'), DONE_EVENT], {
        messages: [
          cardMessage({
            maestroResolved: { approved: true, at: '2026-08-27T00:00:00Z' },
          }),
        ],
        slackConn: { accessToken: 'tok', channelId: 'ch-1' },
      });

      const events = await run(h, undefined, {
        messageId: CARD_ID,
        option: YES,
      });

      // Falls through to a normal turn rather than re-running the action.
      expect(streamedText(events)).toContain('normal turn');
    });

    it('ignores an approval naming a message from another conversation', async () => {
      const h = makeHarness([...textDeltas('normal turn'), DONE_EVENT], {
        messages: [cardMessage()],
        slackConn: { accessToken: 'tok', channelId: 'ch-1' },
      });

      const events = await run(h, undefined, {
        messageId: 'msg-from-somewhere-else',
        option: YES,
      });

      expect(streamedText(events)).toContain('normal turn');
    });

    // Stored metadata is untrusted input, not a capability token.
    it('refuses stored arguments that fail the tool schema', async () => {
      const h = makeHarness([...textDeltas('normal turn'), DONE_EVENT], {
        messages: [
          {
            id: CARD_ID,
            role: 'assistant',
            content: null,
            metadata: {
              maestroQuestion: {
                questions: [],
                pendingAction: {
                  tool: 'send_slack_message',
                  // `channel` must be a string; a tampered blob is rejected.
                  args: { channel: { $ne: null }, message: 'Hello' },
                  yesLabel: YES,
                },
              },
            },
          },
        ],
        slackConn: { accessToken: 'tok', channelId: 'ch-1' },
      });

      const events = await run(h, undefined, {
        messageId: CARD_ID,
        option: YES,
      });

      expect(streamedText(events)).toContain('normal turn');
      expect(h.setMessageMetadata).not.toHaveBeenCalled();
    });

    it('ignores an approval for a card that names an unknown tool', async () => {
      const h = makeHarness([...textDeltas('normal turn'), DONE_EVENT], {
        messages: [
          {
            id: CARD_ID,
            role: 'assistant',
            content: null,
            metadata: {
              maestroQuestion: {
                questions: [],
                pendingAction: {
                  tool: 'tool_that_does_not_exist',
                  args: {},
                  yesLabel: YES,
                },
              },
            },
          },
        ],
      });

      const events = await run(h, undefined, {
        messageId: CARD_ID,
        option: YES,
      });

      expect(streamedText(events)).toContain('normal turn');
    });

    // ask_user questions carry no pendingAction — they must not be treated
    // as approvals.
    it('ignores an approval pointing at an ask_user question', async () => {
      const h = makeHarness([...textDeltas('normal turn'), DONE_EVENT], {
        messages: [
          {
            id: CARD_ID,
            role: 'assistant',
            content: null,
            metadata: {
              maestroQuestion: {
                questions: [
                  {
                    header: 'Tone',
                    question: 'Which tone?',
                    options: ['Friendly', 'Formal'],
                    multiSelect: false,
                  },
                ],
              },
            },
          },
        ],
      });

      const events = await run(h, undefined, {
        messageId: CARD_ID,
        option: 'Friendly',
      });

      expect(streamedText(events)).toContain('normal turn');
    });
  });

  describe('reply tone', () => {
    /** The system prompt the runtime actually received, flattened. */
    function promptOf(h: Harness): string {
      const sent = h.runInputs[0].systemPrompt;
      return Array.isArray(sent) ? sent.join(String.fromCharCode(10)) : sent;
    }

    it('reads the tone from the user row, not the request body', async () => {
      // Tone must survive the bridge (Telegram/WhatsApp), which has no browser
      // to send a preference from -- so the DB is the only source of truth.
      const h = makeHarness([...textDeltas('Hi'), DONE_EVENT], {
        tone: 'simple',
      });

      await run(h);

      expect(h.users.getMaestroTone).toHaveBeenCalledWith(USER_ID);
      expect(promptOf(h)).toContain('Reply style: Simple');
    });

    it('adds nothing for the default voice', async () => {
      const h = makeHarness([...textDeltas('Hi'), DONE_EVENT], {
        tone: 'professional',
      });

      await run(h);

      expect(promptOf(h)).not.toContain('Reply style');
    });

    it('keeps the static prompt first so the cache prefix is stable', async () => {
      const h = makeHarness([...textDeltas('Hi'), DONE_EVENT], {
        tone: 'detailed',
      });

      await run(h);

      const sent = h.runInputs[0].systemPrompt;
      expect(Array.isArray(sent)).toBe(true);
      // A tone block inserted BEFORE the static prompt would invalidate the
      // cached prefix on every turn, for a cosmetic setting.
      expect((sent as string[])[0]).toContain('You are Maestro');
      expect(promptOf(h)).toContain('Reply style: Detailed');
    });

    it('still answers when the tone lookup fails', async () => {
      const h = makeHarness([...textDeltas('Hi'), DONE_EVENT]);
      h.users.getMaestroTone.mockRejectedValue(new Error('db down'));

      const events = await run(h);

      // A cosmetic preference must never take a chat turn down with it.
      expect(names(events)).not.toContain('error');
      expect(promptOf(h)).not.toContain('Reply style');
    });
  });

  describe('abort', () => {
    it('ends quietly, without an error event', async () => {
      const controller = new AbortController();
      const h = makeHarness([...textDeltas('Hi'), DONE_EVENT]);
      controller.abort();

      const events = await run(h, controller.signal);

      expect(names(events)).not.toContain('error');
    });

    /**
     * Pressing Stop is how the controller behaves: it aborts the signal and
     * BREAKS out of its `for await`. Breaking a for-await calls `.return()`
     * on the generator, so it is torn down at whichever `yield` it is
     * sitting on — and every line after the loop, the save included, is
     * skipped. `run()` above cannot show this, because it drains the
     * generator to completion, which a stopped turn never reaches.
     */
    async function stopAfter(h: Harness, n: number): Promise<void> {
      const controller = new AbortController();
      const gen = h.service.streamMessage(
        { conversationId: CONVERSATION_ID, userId: USER_ID, message: 'hi' },
        controller.signal,
      ) as AsyncGenerator<unknown, void, unknown>;

      let seen = 0;
      for await (const _ev of gen) {
        if (++seen >= n) {
          controller.abort();
          break; // exactly what maestro.controller.ts does
        }
      }
    }

    /**
     * What this turn wrote into its own assistant row.
     *
     * The row is OPENED empty before the model runs and finished in place, so
     * the content lands in `updateMessage`, not in an insert.
     */
    function assistantSaves(h: Harness): unknown[][] {
      return h.updateMessage.mock.calls.filter((c) => c[0] === TURN_ID);
    }

    it('keeps what a stopped turn had already written', async () => {
      // The failure this guards: the text was on screen and gone on
      // reload, leaving a question with no reply at all.
      const h = makeHarness([
        ...textDeltas('Here is ', 'your week'),
        DONE_EVENT,
      ]);

      await stopAfter(h, 2);

      const [saved] = assistantSaves(h);
      expect(saved).toBeDefined();
      expect((saved[1] as { content: string }).content).toContain('Here is');
    });

    it('marks the saved row as stopped', async () => {
      // So the panel can draw it as an interrupted answer after a reload,
      // rather than as a reply that merely ended early.
      const h = makeHarness([...textDeltas('Half an ', 'answer'), DONE_EVENT]);

      await stopAfter(h, 2);

      expect(
        (assistantSaves(h)[0][1] as { metadata: unknown }).metadata,
      ).toMatchObject({
        maestroStopped: true,
        maestroTurn: { status: 'stopped' },
      });
    });

    it('writes nothing when the turn was stopped before it spoke', async () => {
      // An empty assistant row is worse than none: it reads as Maestro
      // having answered with silence. The row this turn opened for itself is
      // removed rather than left behind blank.
      const h = makeHarness([...textDeltas('   '), DONE_EVENT]);

      await stopAfter(h, 1);

      expect(assistantSaves(h)).toHaveLength(0);
      expect(h.deleteMessage).toHaveBeenCalledWith(TURN_ID);
    });

    /**
     * A stopped turn is still PAID for.
     *
     * The tokens are spent at Anthropic the moment the model runs, so a turn
     * the user cuts short costs real money. Metering used to sit on the
     * success path only — and the teardown that skips the save skips that
     * line too — so pressing Stop was a way to use Maestro for nothing, and
     * the exploit was "press Stop on every turn".
     *
     * The spend is known mid-flight because the runtime reports a running
     * total as it accrues; without that the service would be charging an
     * estimate.
     */
    const USAGE_EVENT = {
      type: 'usage',
      usage: { inputTokens: 400, outputTokens: 200, costUsd: 0 },
    } as AgentEvent;

    it('bills a stopped turn for what it had really spent', async () => {
      // The usage lands first — as it does live, where the runtime reports
      // the running total as each assistant message arrives — and the stop
      // comes well before the stream would have ended.
      const h = makeHarness([
        USAGE_EVENT,
        ...textDeltas('one ', 'two ', 'three ', 'four ', 'five ', 'six '),
        DONE_EVENT,
      ]);

      await stopAfter(h, 2);

      // 400 in + 200 out = 600 real → 6 user tokens, charged even though
      // `done` never arrived.
      expect(h.recordUsage).toHaveBeenCalledWith(
        WORKSPACE_ID,
        USER_ID,
        6,
        'maestro_chat',
        expect.any(Object),
        { billable: true },
      );
    });

    it('charges a stopped turn once, not twice', async () => {
      // The `finally` runs on every path, including the one that already
      // metered — a second charge would bill the same tokens twice.
      const h = makeHarness([
        USAGE_EVENT,
        ...textDeltas('All of it'),
        DONE_EVENT,
      ]);

      await run(h);

      expect(h.recordUsage).toHaveBeenCalledTimes(1);
    });

    it('bills nothing when the turn was stopped before the model ran', async () => {
      // No usage reported means no tokens were spent — charging the 1-token
      // floor here would invent a cost the workspace never incurred. No
      // `done` is scripted precisely because that is the case being pinned:
      // a turn cut short before any spend was reported at all.
      const h = makeHarness(
        textDeltas('one ', 'two ', 'three ', 'four ', 'five ', 'six '),
      );

      await stopAfter(h, 1);

      expect(h.recordUsage).not.toHaveBeenCalled();
    });

    it('does not bill a stopped BYOK turn', async () => {
      // The workspace already paid Anthropic with its own key; the rescue
      // must honour that the same way the success path does.
      const h = makeHarness(
        [
          USAGE_EVENT,
          ...textDeltas('one ', 'two ', 'three ', 'four ', 'five ', 'six '),
          DONE_EVENT,
        ],
        { byokKey: 'sk-ant-workspace-key' },
      );

      await stopAfter(h, 2);

      expect(h.recordUsage).toHaveBeenCalledWith(
        WORKSPACE_ID,
        USER_ID,
        expect.any(Number),
        'maestro_chat',
        expect.any(Object),
        { billable: false },
      );
    });

    it('does not save the answer twice', async () => {
      // A turn that finishes normally saves below, with its full metadata.
      // If the rescue fired as well, the thread would hold the reply twice.
      const h = makeHarness([...textDeltas('All done'), DONE_EVENT]);

      await run(h);

      expect(assistantSaves(h)).toHaveLength(1);
    });
  });
});

describe('MaestroService.runHeadlessTurn (bridge)', () => {
  const CARD_YES = 'Yes, publish';
  const cardPayload = (extra: Record<string, unknown> = {}) => ({
    kind: 'question',
    shown: true,
    questions: [
      {
        header: 'Confirm',
        question: 'Publish now?',
        options: [CARD_YES, 'No, cancel'],
        multiSelect: false,
      },
    ],
    instruction: 'stop',
    pendingAction: { tool: 'publish_post', args: {}, yesLabel: CARD_YES },
    ...extra,
  });

  /** Replace streamMessage with a scripted event list; returns the spy. */
  function scripted(
    h: ReturnType<typeof makeHarness>,
    events: Array<{ event: string; data: Record<string, unknown> }>,
  ) {
    return jest
      .spyOn(h.service, 'streamMessage')
      .mockImplementation(async function* () {
        for (const ev of events) yield ev as never;
      } as never);
  }

  const toolResult = (payload: unknown) => ({
    event: 'tool_result',
    data: {
      tool: 'publish_post',
      output: [{ type: 'text', text: JSON.stringify(payload) }],
      isError: false,
    },
  });
  const complete = (messageId: string) => ({
    event: 'message_complete',
    data: { content: '', messageId },
  });

  it('forwards an approval to streamMessage', async () => {
    const h = makeHarness([DONE_EVENT]);
    const spy = scripted(h, [complete('m-2')]);

    await h.service.runHeadlessTurn({
      conversationId: CONVERSATION_ID,
      userId: USER_ID,
      message: CARD_YES,
      approval: { messageId: 'm-card', option: CARD_YES },
    });

    expect(spy.mock.calls[0][0]).toMatchObject({
      approval: { messageId: 'm-card', option: CARD_YES },
    });
  });

  it('sends no approval on a typed turn', async () => {
    const h = makeHarness([DONE_EVENT]);
    const spy = scripted(h, [complete('m-2')]);

    await h.service.runHeadlessTurn({
      conversationId: CONVERSATION_ID,
      userId: USER_ID,
      message: 'hello',
    });

    expect(spy.mock.calls[0][0]).not.toHaveProperty('approval');
  });

  it('a typed-yes confirm card carries its message id, yes label and mode', async () => {
    const h = makeHarness([DONE_EVENT]);
    scripted(h, [
      toolResult(cardPayload({ approval: 'typed-yes' })),
      complete('m-card'),
    ]);

    const result = await h.service.runHeadlessTurn({
      conversationId: CONVERSATION_ID,
      userId: USER_ID,
      message: 'publish it',
    });

    expect(result.confirm).toEqual({
      messageId: 'm-card',
      yesLabel: CARD_YES,
      approval: 'typed-yes',
    });
  });

  it.each([
    ['no approval field', {}],
    ['an unknown mode', { approval: 'anything' }],
    ['a tainted typed-yes card', { approval: 'typed-yes', tainted: true }],
  ])('%s is web-only', async (_label, extra) => {
    const h = makeHarness([DONE_EVENT]);
    scripted(h, [toolResult(cardPayload(extra)), complete('m-card')]);

    const result = await h.service.runHeadlessTurn({
      conversationId: CONVERSATION_ID,
      userId: USER_ID,
      message: 'publish it',
    });

    expect(result.confirm?.approval).toBe('web-only');
  });

  it('an ask_user question carries no confirm facts', async () => {
    const h = makeHarness([DONE_EVENT]);
    const ask = cardPayload();
    delete (ask as { pendingAction?: unknown }).pendingAction;
    scripted(h, [toolResult(ask), complete('m-ask')]);

    const result = await h.service.runHeadlessTurn({
      conversationId: CONVERSATION_ID,
      userId: USER_ID,
      message: 'when?',
    });

    expect(result.question?.questions).toHaveLength(1);
    expect(result.confirm).toBeUndefined();
  });

  it('a generated image goes out as media, before any stock grid', async () => {
    const h = makeHarness([DONE_EVENT]);
    const generated = (url: string) => ({
      event: 'tool_result',
      data: {
        tool: 'generate_image',
        output: [
          {
            type: 'text',
            text: JSON.stringify({
              kind: 'generated_image',
              ok: true,
              image: {
                url,
                width: 1024,
                height: 1024,
                libraryItemId: 'lib-1',
                model: 'flux-2-klein-9b',
                aspect: 'square',
              },
              prompt: 'a red bicycle',
            }),
          },
        ],
        isError: false,
      },
    });
    scripted(h, [
      {
        event: 'tool_result',
        data: {
          tool: 'search_media',
          output: [
            {
              type: 'text',
              text: JSON.stringify({
                kind: 'media',
                items: [{ url: 'https://stock.example.com/s.jpg' }],
              }),
            },
          ],
          isError: false,
        },
      },
      generated('https://cdn.example.com/one.png'),
      generated('https://cdn.example.com/two.png'),
      complete('m-1'),
    ]);

    const result = await h.service.runHeadlessTurn({
      conversationId: CONVERSATION_ID,
      userId: USER_ID,
      message: 'make me a red bicycle',
    });

    expect(result.media).toEqual([
      { url: 'https://cdn.example.com/one.png', title: 'a red bicycle' },
      { url: 'https://cdn.example.com/two.png', title: 'a red bicycle' },
      { url: 'https://stock.example.com/s.jpg', title: undefined },
    ]);
  });

  it('a made file goes out as media (a document on WhatsApp), a chart as a text summary', async () => {
    const h = makeHarness([DONE_EVENT]);
    const result = (tool: string, payload: unknown) => ({
      event: 'tool_result',
      data: {
        tool,
        output: [{ type: 'text', text: JSON.stringify(payload) }],
        isError: false,
      },
    });
    scripted(h, [
      result('export_file', {
        kind: 'file',
        ok: true,
        file: {
          name: 'dec.pdf',
          format: 'pdf',
          mime: 'application/pdf',
          size: 10,
          url: 'https://cdn.example.com/maestro-exports/ws/id/dec.pdf',
          rows: 2,
        },
      }),
      result('show_chart', {
        kind: 'chart',
        ok: true,
        chart: {
          type: 'bar',
          title: 'Reach by channel',
          xKey: 'c',
          series: [{ key: 'r', label: 'Reach' }],
          data: [
            { c: 'IG', r: 10 },
            { c: 'LI', r: 30 },
          ],
        },
      }),
      {
        event: 'message_complete',
        data: { content: 'Done.', messageId: 'm-1' },
      },
    ]);

    const out = await h.service.runHeadlessTurn({
      conversationId: CONVERSATION_ID,
      userId: USER_ID,
      message: 'export it',
    });

    expect(out.media).toEqual([
      {
        url: 'https://cdn.example.com/maestro-exports/ws/id/dec.pdf',
        title: 'dec.pdf',
      },
    ]);
    expect(out.text).toBe('Done.\n\nReach by channel\nLI: 30\nIG: 10');
  });

  it('a batch sends every made image as media, and ignores progress', async () => {
    const h = makeHarness([DONE_EVENT]);
    const img = (url: string) => ({
      url,
      width: 1,
      height: 1,
      libraryItemId: 'l',
      model: 'flux-2-klein-9b',
      aspect: 'square',
    });
    scripted(h, [
      {
        event: 'tool_progress',
        data: { tool: 'generate_images', items: [] },
      },
      {
        event: 'tool_result',
        data: {
          tool: 'generate_images',
          output: [
            {
              type: 'text',
              text: JSON.stringify({
                kind: 'generated_images',
                ok: true,
                items: [
                  {
                    index: 0,
                    prompt: 'a lioness',
                    ok: true,
                    image: img('https://c/0.png'),
                  },
                  { index: 1, prompt: 'a husky', ok: false, message: 'busy' },
                  {
                    index: 2,
                    prompt: 'a summit',
                    ok: true,
                    image: img('https://c/2.png'),
                  },
                ],
              }),
            },
          ],
          isError: false,
        },
      },
      complete('m-1'),
    ]);

    const result = await h.service.runHeadlessTurn({
      conversationId: CONVERSATION_ID,
      userId: USER_ID,
      message: 'three covers',
    });

    expect(result.media).toEqual([
      { url: 'https://c/0.png', title: 'a lioness' },
      { url: 'https://c/2.png', title: 'a summit' },
    ]);
  });

  it('a failed generation sends no media', async () => {
    const h = makeHarness([DONE_EVENT]);
    scripted(h, [
      {
        event: 'tool_result',
        data: {
          tool: 'generate_image',
          output: [
            {
              type: 'text',
              text: JSON.stringify({
                kind: 'generated_image',
                ok: false,
                message: "Image generation isn't set up on this server yet.",
                prompt: 'a cat',
              }),
            },
          ],
          isError: false,
        },
      },
      complete('m-1'),
    ]);

    const result = await h.service.runHeadlessTurn({
      conversationId: CONVERSATION_ID,
      userId: USER_ID,
      message: 'make a cat',
    });

    expect(result.media).toBeUndefined();
  });

  it('a card from a turn that errored has no message id to approve', async () => {
    const h = makeHarness([DONE_EVENT]);
    scripted(h, [
      toolResult(cardPayload({ approval: 'typed-yes' })),
      { event: 'error', data: { message: 'boom' } },
    ]);

    const result = await h.service.runHeadlessTurn({
      conversationId: CONVERSATION_ID,
      userId: USER_ID,
      message: 'publish it',
    });

    expect(result.confirm).toBeDefined();
    expect(result.confirm?.messageId).toBeUndefined();
  });
});

describe('MaestroService.streamMessage — mid-turn message queue', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    process.env.ANTHROPIC_API_KEY = 'sk-ant-platform-key';
    delete process.env.MAESTRO_AUTH_MODE;
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  /** A queue that holds what the test puts in it, like the Redis one. */
  function fakeQueue(opts: { opens?: boolean } = {}) {
    let waiting: Array<{ id: string; text: string }> = [];
    const queue = {
      add: (id: string, text: string) => waiting.push({ id, text }),
      open: jest.fn().mockResolvedValue(opts.opens ?? true),
      peek: jest.fn(() => Promise.resolve([...waiting])),
      // Like the Redis script: only the named ones, only with the same text.
      takeItems: jest.fn(
        (
          _c: string,
          _t: string,
          items: Array<{ id: string; text: string }>,
        ) => {
          const taken = items.filter((i) =>
            waiting.some((w) => w.id === i.id && w.text === i.text),
          );
          waiting = waiting.filter((w) => !taken.some((t) => t.id === w.id));
          return Promise.resolve(taken);
        },
      ),
      finish: jest.fn(() => {
        const out = waiting;
        waiting = [];
        return Promise.resolve(out);
      }),
    };
    return queue;
  }

  /** A runtime that runs one tool, then picks up the way both runtimes do. */
  function pickupScript(after: AgentEvent[] = [DONE_EVENT]) {
    return (input: { queue?: TurnMessageQueue }) =>
      (async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'tool_call', id: 't-1', name: 'list_posts', input: {} };
        yield {
          type: 'tool_result',
          id: 't-1',
          name: 'list_posts',
          output: [{ type: 'text', text: '{"posts":[]}' }],
          isError: false,
        };
        for (const item of (await input.queue?.take()) ?? []) {
          yield { type: 'queued_message_taken', ...item, at: 0 };
        }
        yield { type: 'text_delta', text: 'Done, and blue.' };
        for (const ev of after) yield ev;
      })();
  }

  function runWeb(h: Harness, signal?: AbortSignal) {
    return run(h, signal);
  }

  /** A judge that answers by message text; anything unnamed is set aside. */
  function judge(verdicts: Record<string, QueueVerdict> = {}) {
    return {
      classify: jest.fn((input: TriageInput) =>
        Promise.resolve(verdicts[input.message] ?? 'separate'),
      ),
    };
  }

  function runAsking(h: Harness, message: string) {
    return collect(
      h.service.streamMessage(
        { conversationId: CONVERSATION_ID, userId: USER_ID, message },
        new AbortController().signal,
      ) as AsyncGenerator<unknown, void, unknown>,
    );
  }

  it('opens the queue under the turn id, and streams and stores what was taken', async () => {
    const queue = fakeQueue();
    queue.add('q-1', 'also make it blue');
    const h = makeHarness([], {
      messageQueue: queue,
      queueTriage: judge({ 'also make it blue': 'steer' }),
      script: pickupScript(),
    });

    const events = await runWeb(h);

    expect(queue.open).toHaveBeenCalledWith(CONVERSATION_ID, TURN_ID);
    const taken = events.find((e) => e.event === 'queued_message_taken');
    expect(taken?.data).toEqual({
      id: 'q-1',
      text: 'also make it blue',
      at: 0,
    });
    // Before the reply that answered it.
    expect(names(events).indexOf('queued_message_taken')).toBeLessThan(
      names(events).indexOf('message_complete'),
    );

    const saved = h.updateMessage.mock.calls.find((c) => c[0] === TURN_ID);
    expect(
      (saved?.[1] as { metadata: Record<string, unknown> }).metadata
        .maestroInjectedMessages,
    ).toEqual([{ id: 'q-1', text: 'also make it blue', at: 0 }]);
  });

  it('the live bug: an unrelated request is NOT injected; it comes back in done.queue for its own turn', async () => {
    const queue = fakeQueue();
    queue.add('q-1', 'Give me some heavy bikes images');
    const triage = judge();
    const h = makeHarness([], {
      messageQueue: queue,
      queueTriage: triage,
      script: pickupScript(),
    });

    const events = await runAsking(
      h,
      'What are the biggest social media trends this week? Search the web',
    );

    // Judged against the request the turn is answering.
    expect(triage.classify).toHaveBeenCalledWith({
      request:
        'What are the biggest social media trends this week? Search the web',
      steered: [],
      setAside: [],
      message: 'Give me some heavy bikes images',
    });
    expect(events.some((e) => e.event === 'queued_message_taken')).toBe(false);
    expect(queue.takeItems).not.toHaveBeenCalled();
    expect(events.find((e) => e.event === 'done')?.data.queue).toEqual([
      { id: 'q-1', text: 'Give me some heavy bikes images' },
    ]);
    const saved = h.updateMessage.mock.calls.find((c) => c[0] === TURN_ID);
    expect(
      (saved?.[1] as { metadata: Record<string, unknown> }).metadata
        .maestroInjectedMessages,
    ).toBeUndefined();
  });

  it('FIFO per class: a steer queued behind a separate one is still injected; the separate one keeps its place', async () => {
    const queue = fakeQueue();
    queue.add('q-1', 'Give me some heavy bikes images');
    queue.add('q-2', 'only Instagram trends please');
    queue.add('q-3', 'make them red');
    const triage = judge({ 'only Instagram trends please': 'steer' });
    const h = makeHarness([], {
      messageQueue: queue,
      queueTriage: triage,
      script: pickupScript(),
    });

    const events = await runAsking(h, 'What are the trends this week?');

    const taken = events.filter((e) => e.event === 'queued_message_taken');
    expect(taken.map((e) => e.data.id)).toEqual(['q-2']);
    expect(events.find((e) => e.event === 'done')?.data.queue).toEqual([
      { id: 'q-1', text: 'Give me some heavy bikes images' },
      { id: 'q-3', text: 'make them red' },
    ]);
    // Each judgement sees the ones before it: the follow-up to the bikes
    // request is judged knowing the bikes request was set aside.
    expect(triage.classify).toHaveBeenLastCalledWith({
      request: 'What are the trends this week?',
      steered: ['only Instagram trends please'],
      setAside: ['Give me some heavy bikes images'],
      message: 'make them red',
    });
  });

  it('judges each queued message once per turn, however many boundaries it waits through', async () => {
    const queue = fakeQueue();
    queue.add('q-1', 'Give me some heavy bikes images');
    const triage = judge();
    const h = makeHarness([], {
      messageQueue: queue,
      queueTriage: triage,
      script: (input) =>
        // eslint-disable-next-line @typescript-eslint/require-await -- scripted events
        (async function* (): AsyncGenerator<AgentEvent> {
          // Three tool boundaries; a second message arrives at the second.
          expect(await input.queue?.take()).toEqual([]);
          queue.add('q-2', 'shorter please');
          expect(await input.queue?.take()).toEqual([]);
          expect(await input.queue?.take()).toEqual([]);
          yield DONE_EVENT;
        })(),
    });

    await runWeb(h);

    expect(triage.classify).toHaveBeenCalledTimes(2);
    expect(triage.classify.mock.calls.map(([i]) => i.message)).toEqual([
      'Give me some heavy bikes images',
      'shorter please',
    ]);
  });

  it('with no judge at all, everything is set aside (the fail-safe), never dropped', async () => {
    const queue = fakeQueue();
    queue.add('q-1', 'also make it blue');
    const h = makeHarness([], { messageQueue: queue, script: pickupScript() });

    const events = await runWeb(h);

    expect(events.some((e) => e.event === 'queued_message_taken')).toBe(false);
    expect(events.find((e) => e.event === 'done')?.data.queue).toEqual([
      { id: 'q-1', text: 'also make it blue' },
    ]);
  });

  it('MAESTRO_MESSAGE_QUEUE=off: no queue is opened and nothing is judged', async () => {
    process.env.MAESTRO_MESSAGE_QUEUE = 'off';
    const queue = fakeQueue();
    const triage = judge({ 'also make it blue': 'steer' });
    const h = makeHarness([...textDeltas('Hi'), DONE_EVENT], {
      messageQueue: queue,
      queueTriage: triage,
    });

    const events = await runWeb(h);

    expect(queue.open).not.toHaveBeenCalled();
    expect(h.runInputs[0].queue).toBeUndefined();
    expect(triage.classify).not.toHaveBeenCalled();
    expect(events.find((e) => e.event === 'done')?.data.queue).toEqual([]);
  });

  it('hands back what is still queued on done, runtime leftovers first', async () => {
    const queue = fakeQueue();
    const h = makeHarness([], {
      messageQueue: queue,
      script: () =>
        // eslint-disable-next-line @typescript-eslint/require-await -- scripted events
        (async function* (): AsyncGenerator<AgentEvent> {
          yield { type: 'text_delta', text: 'Hi' };
          // Typed after the last tool, so the model never reached it.
          queue.add('q-2', 'still waiting');
          yield {
            type: 'queued_messages_unconsumed',
            items: [{ id: 'q-1', text: 'sent, never read' }],
          };
          yield DONE_EVENT;
        })(),
    });

    const events = await runWeb(h);

    const done = events.find((e) => e.event === 'done');
    expect(done?.data.queue).toEqual([
      { id: 'q-1', text: 'sent, never read' },
      { id: 'q-2', text: 'still waiting' },
    ]);
    expect(queue.finish).toHaveBeenCalledWith(CONVERSATION_ID, TURN_ID);
  });

  it('done always carries a queue, empty when nothing waited', async () => {
    const h = makeHarness([...textDeltas('Hi'), DONE_EVENT], {
      messageQueue: fakeQueue(),
    });
    const done = (await runWeb(h)).find((e) => e.event === 'done');
    expect(done?.data.queue).toEqual([]);
  });

  it('an error ends the queue and hands it back on the error event', async () => {
    const queue = fakeQueue();
    const h = makeHarness([], {
      messageQueue: queue,
      script: () =>
        // eslint-disable-next-line @typescript-eslint/require-await -- scripted events
        (async function* (): AsyncGenerator<AgentEvent> {
          queue.add('q-1', 'never reached');
          yield { type: 'error', message: 'boom' };
        })(),
    });

    const events = await runWeb(h);

    const error = events.find((e) => e.event === 'error');
    expect(error?.data).toEqual({
      message: 'boom',
      queue: [{ id: 'q-1', text: 'never reached' }],
    });
  });

  it('a stopped turn still clears its queue', async () => {
    const queue = fakeQueue();
    const h = makeHarness([...textDeltas('Hi', ' there'), DONE_EVENT], {
      messageQueue: queue,
    });
    const controller = new AbortController();
    const gen = h.service.streamMessage(
      { conversationId: CONVERSATION_ID, userId: USER_ID, message: 'hi' },
      controller.signal,
    ) as AsyncGenerator<unknown, void, unknown>;
    for await (const ev of gen) {
      if ((ev as Emitted).event === 'message_start') {
        controller.abort();
        break;
      }
    }
    expect(queue.finish).toHaveBeenCalledWith(CONVERSATION_ID, TURN_ID);
  });

  it('nothing is taken once the turn has shown a question card', async () => {
    const queue = fakeQueue();
    queue.add('q-1', 'wait');
    const h = makeHarness([], {
      messageQueue: queue,
      script: (input) =>
        (async function* (): AsyncGenerator<AgentEvent> {
          yield { type: 'tool_call', id: 't-1', name: 'ask_user', input: {} };
          yield {
            type: 'tool_result',
            id: 't-1',
            name: 'ask_user',
            output: [
              {
                type: 'text',
                text: JSON.stringify({
                  kind: 'question',
                  questions: [{ question: 'Which one?', options: ['A'] }],
                }),
              },
            ],
            isError: false,
          };
          expect(await input.queue?.take()).toEqual([]);
          yield DONE_EVENT;
        })(),
    });

    const events = await runWeb(h);

    expect(queue.peek).not.toHaveBeenCalled();
    expect(queue.takeItems).not.toHaveBeenCalled();
    expect(events.find((e) => e.event === 'done')?.data.queue).toEqual([
      { id: 'q-1', text: 'wait' },
    ]);
  });

  it('a bridge turn never opens a queue', async () => {
    const queue = fakeQueue();
    const h = makeHarness([...textDeltas('Hi'), DONE_EVENT], {
      messageQueue: queue,
    });
    const events = await collect(
      h.service.streamMessage(
        {
          conversationId: CONVERSATION_ID,
          userId: USER_ID,
          message: 'hi',
          sourceChannel: 'telegram',
        },
        new AbortController().signal,
      ) as AsyncGenerator<unknown, void, unknown>,
    );
    expect(queue.open).not.toHaveBeenCalled();
    expect(h.runInputs[0].queue).toBeUndefined();
    expect(events.find((e) => e.event === 'done')?.data.queue).toEqual([]);
  });

  it('runs without a queue when it cannot be opened', async () => {
    const queue = fakeQueue({ opens: false });
    const h = makeHarness([...textDeltas('Hi'), DONE_EVENT], {
      messageQueue: queue,
    });
    await runWeb(h);
    expect(h.runInputs[0].queue).toBeUndefined();
    expect(queue.finish).not.toHaveBeenCalled();
  });

  it('a later turn replays what the user added mid-turn', async () => {
    const h = makeHarness([...textDeltas('Hi'), DONE_EVENT], {
      messages: [
        { role: 'user', content: 'make a post', metadata: null },
        {
          role: 'assistant',
          content: 'Here it is, in blue.',
          metadata: {
            maestroInjectedMessages: [
              { id: 'q-1', text: 'make it blue', at: 0 },
              { bogus: true },
            ],
          },
        },
        { role: 'user', content: 'current', metadata: null },
      ],
    });

    await runWeb(h);

    const reply = h.runInputs[0].history?.find((t) => t.role === 'assistant');
    expect(reply?.content).toContain('"make it blue"');
    expect(reply?.content).toContain('Here it is, in blue.');
  });
});

describe('MaestroService — plans, checkpoints and tool placement', () => {
  /** The metadata the turn's row was finished with. */
  function savedMeta<T>(h: Harness): T | undefined {
    const calls = h.updateMessage.mock.calls.filter((c) => c[0] === TURN_ID);
    const last = calls[calls.length - 1];
    return (last?.[1] as { metadata?: T } | undefined)?.metadata;
  }
  function savedContent(h: Harness): string | null | undefined {
    const calls = h.updateMessage.mock.calls.filter((c) => c[0] === TURN_ID);
    return (calls[calls.length - 1]?.[1] as { content?: string | null })
      ?.content;
  }

  const call = (id: string, name: string) =>
    ({ type: 'tool_call', id, name, input: {} }) as AgentEvent;
  const result = (id: string, name: string, payload: unknown) =>
    ({
      type: 'tool_result',
      id,
      name,
      output: [{ type: 'text', text: JSON.stringify(payload) }],
      isError: false,
    }) as AgentEvent;

  const plan = (status: string) => ({
    kind: 'plan',
    ok: true,
    plan: {
      title: 'Instagram post',
      steps: [
        { id: 'needs', label: 'Check the rules', status: 'done' },
        { id: 'image', label: 'Pick an image', status },
      ],
    },
  });

  describe('maestroToolTextOffsets / tool_executing.textOffset', () => {
    /**
     * The same reply as each runtime streams it. Messages API: per round,
     * its text, then each call followed by its result. Agent SDK: the
     * round's text, then every tool_use of the assistant message, then the
     * results (user message). Both name calls by the model's tool_use id.
     */
    const PRE = '\n  Let me check the rules. ';
    const MID = 'Here are two options.';
    const END = ' Pick one.\n__FOLLOWUPS__ a | b';
    const r1 = plan('active');
    const r2 = { kind: 'media', items: [{ id: 'x' }], selectable: true };
    const shapes: Record<string, AgentEvent[]> = {
      'messages-api': [
        ...textDeltas(...chunked(PRE, 4)),
        call('toolu_A', 'update_plan'),
        result('toolu_A', 'update_plan', r1),
        call('toolu_B', 'search_media'),
        result('toolu_B', 'search_media', r2),
        ...textDeltas(...chunked(MID, 5)),
        call('toolu_C', 'update_plan'),
        result('toolu_C', 'update_plan', plan('blocked')),
        ...textDeltas(...chunked(END, 3)),
        DONE_EVENT,
      ],
      'claude-agent-sdk': [
        ...textDeltas(...chunked(PRE, 7)),
        call('toolu_A', 'update_plan'),
        call('toolu_B', 'search_media'),
        result('toolu_A', 'update_plan', r1),
        result('toolu_B', 'search_media', r2),
        ...textDeltas(MID),
        call('toolu_C', 'update_plan'),
        result('toolu_C', 'update_plan', plan('blocked')),
        ...textDeltas(END),
        DONE_EVENT,
      ],
    };

    it.each(Object.keys(shapes))(
      '%s: the live offset is the text streamed before the call',
      async (shape) => {
        const h = makeHarness(shapes[shape]);
        const events = await run(h);
        const seen: Record<string, number> = {};
        let streamed = '';
        for (const ev of events) {
          if (ev.event === 'message_stream')
            streamed += ev.data.token as string;
          if (ev.event === 'tool_executing') {
            // Exactly what the client holds at that moment.
            expect(ev.data.textOffset).toBe(streamed.length);
            seen[ev.data.id as string] = ev.data.textOffset as number;
          }
        }
        expect(seen).toEqual({
          toolu_A: PRE.length,
          toolu_B: PRE.length,
          toolu_C: PRE.length + MID.length,
        });
        // tool_result carries the same id as the call it answers.
        const resultIds = events
          .filter((e) => e.event === 'tool_result')
          .map((e) => e.data.id);
        expect(resultIds.sort()).toEqual(['toolu_A', 'toolu_B', 'toolu_C']);
      },
    );

    it.each(Object.keys(shapes))(
      '%s: stored offsets index the stored (trimmed) text',
      async (shape) => {
        const h = makeHarness(shapes[shape]);
        await run(h);
        const content = savedContent(h)!;
        const meta = savedMeta<{
          maestroToolTextOffsets: Record<string, number>;
          maestroToolCalls: { id: string; tool: string }[];
        }>(h)!;
        expect(content).toBe(`${PRE}${MID} Pick one.`.trim());
        const at = meta.maestroToolTextOffsets;
        expect(content.slice(0, at.toolu_A)).toBe('Let me check the rules. ');
        expect(at.toolu_B).toBe(at.toolu_A);
        expect(content.slice(at.toolu_A, at.toolu_C)).toBe(MID);
        expect(content.slice(at.toolu_C)).toBe(' Pick one.');
        // The ordered call list uses the same ids.
        expect(meta.maestroToolCalls.map((c) => c.id).sort()).toEqual([
          'toolu_A',
          'toolu_B',
          'toolu_C',
        ]);
        expect(Object.keys(at).sort()).toEqual(
          meta.maestroToolCalls.map((c) => c.id).sort(),
        );
      },
    );

    it('sends held-back text before the call, and the streamed text still adds up', async () => {
      // "Done." is under the marker length: without the flush it would still
      // be held back when the call starts, and the offset would be 0.
      const h = makeHarness([
        ...textDeltas('Done.'),
        call('t1', 'update_plan'),
        result('t1', 'update_plan', plan('done')),
        ...textDeltas(' Next.'),
        DONE_EVENT,
      ]);
      const events = await run(h);
      const executing = events.find((e) => e.event === 'tool_executing');
      expect(executing?.data.textOffset).toBe('Done.'.length);
      expect(streamedText(events)).toBe('Done. Next.');
      expect(
        savedMeta<{ maestroToolTextOffsets: Record<string, number> }>(h)
          ?.maestroToolTextOffsets,
      ).toEqual({ t1: 5 });
    });

    it('a failed call is marked in the stored list', async () => {
      const h = makeHarness([
        call('t1', 'list_posts'),
        {
          type: 'tool_result',
          id: 't1',
          name: 'list_posts',
          output: [{ type: 'text', text: 'boom' }],
          isError: true,
        } as AgentEvent,
        ...textDeltas('That failed.'),
        DONE_EVENT,
      ]);
      await run(h);
      expect(
        savedMeta<{ maestroToolCalls: unknown[] }>(h)?.maestroToolCalls,
      ).toEqual([{ id: 't1', tool: 'list_posts', isError: true }]);
    });

    it('a turn with no tool calls stores no offsets', async () => {
      const h = makeHarness([...textDeltas('Hi there.'), DONE_EVENT]);
      await run(h);
      expect(savedMeta(h)).not.toHaveProperty('maestroToolTextOffsets');
    });

    it('stored cards name the call that drew them', async () => {
      const image = {
        url: 'https://cdn.example.com/a.png',
        width: 1,
        height: 1,
        libraryItemId: 'lib-1',
        model: 'm',
        aspect: 'square',
      };
      const h = makeHarness([
        call('g1', 'generate_image'),
        result('g1', 'generate_image', {
          kind: 'generated_image',
          ok: true,
          image,
          prompt: 'p',
          selectable: true,
        }),
        call('g2', 'generate_images'),
        result('g2', 'generate_images', {
          kind: 'generated_images',
          ok: true,
          selectable: true,
          items: [{ index: 0, prompt: 'q', ok: true, image }],
        }),
        ...textDeltas('Pick one.'),
        DONE_EVENT,
      ]);
      await run(h);
      const meta = savedMeta<{
        maestroGeneratedImages: Record<string, unknown>[];
        maestroGeneratedImageBatches: Record<string, unknown>[];
      }>(h)!;
      expect(meta.maestroGeneratedImages).toEqual([
        { prompt: 'p', ok: true, image, selectable: true, toolCallId: 'g1' },
      ]);
      expect(meta.maestroGeneratedImageBatches).toEqual([
        {
          items: [{ index: 0, prompt: 'q', ok: true, image }],
          selectable: true,
          toolCallId: 'g2',
        },
      ]);
    });
  });

  describe('maestroPlan', () => {
    it('stores the LAST valid snapshot of the turn', async () => {
      const h = makeHarness([
        call('p1', 'update_plan'),
        result('p1', 'update_plan', plan('active')),
        call('p2', 'update_plan'),
        result('p2', 'update_plan', plan('blocked')),
        // A refused call does not replace the plan.
        call('p3', 'update_plan'),
        result('p3', 'update_plan', { kind: 'plan', ok: false, message: 'x' }),
        ...textDeltas('Which one?'),
        DONE_EVENT,
      ]);
      await run(h);
      expect(savedMeta<{ maestroPlan: unknown }>(h)?.maestroPlan).toEqual(
        plan('blocked').plan,
      );
    });

    it('a checkpoint that ends on the plan card alone is still saved', async () => {
      const h = makeHarness([
        call('p1', 'update_plan'),
        result('p1', 'update_plan', plan('blocked')),
        DONE_EVENT,
      ]);
      await run(h);
      expect(h.deleteMessage).not.toHaveBeenCalled();
      expect(savedMeta<{ maestroPlan: unknown }>(h)?.maestroPlan).toEqual(
        plan('blocked').plan,
      );
    });

    it('a later turn sees the plan to resume, even from a cards-only reply', async () => {
      const h = makeHarness([...textDeltas('On it.'), DONE_EVENT], {
        messages: [
          {
            role: 'user',
            content: 'make me an Instagram post',
            metadata: null,
          },
          {
            role: 'assistant',
            content: null,
            metadata: { maestroPlan: plan('blocked').plan },
          },
          { role: 'user', content: 'current', metadata: null },
        ],
      });
      await run(h);
      const reply = h.runInputs[0].history?.find((t) => t.role === 'assistant');
      expect(reply?.content).toContain('image "Pick an image" blocked');
      expect(reply?.content).toContain('call update_plan with the whole plan');
    });
  });

  describe('the plan the last reply left, on the turn', () => {
    const history = (metadata: unknown) => [
      { role: 'user', content: 'make me an Instagram post', metadata: null },
      { role: 'assistant', content: 'Pick one.', metadata },
      { role: 'user', content: 'current', metadata: null },
    ];

    it("is carried on when the message answers the reply's card", async () => {
      const h = makeHarness([DONE_EVENT], {
        messages: history({
          maestroPlan: plan('blocked').plan,
          maestroQuestion: { questions: [] },
        }),
      });
      await run(h);
      // The step waited for this answer, so it is under way again.
      expect(h.runInputs[0].ctx?.turn?.priorPlan).toEqual(plan('active').plan);
    });

    it('is left alone by a new request at a pick grid', async () => {
      const h = makeHarness([DONE_EVENT], {
        messages: history({ maestroPlan: plan('blocked').plan }),
      });
      await run(h);
      expect(h.runInputs[0].ctx?.turn).not.toHaveProperty('priorPlan');
    });

    it('is absent when the latest reply drew no plan', async () => {
      const h = makeHarness([DONE_EVENT], { messages: history(null) });
      await run(h);
      expect(h.runInputs[0].ctx?.turn).not.toHaveProperty('priorPlan');
    });
  });

  describe('a pick of a generated picture', () => {
    const image = (n: number) => ({
      url: `https://cdn.example.com/gen-${n}.png`,
      width: 1,
      height: 1,
      libraryItemId: `lib-${n}`,
      model: 'm',
      aspect: 'portrait',
    });
    const checkpoint = {
      role: 'assistant',
      content: 'Here are two. Pick one.',
      metadata: {
        maestroGeneratedImageBatches: [
          {
            selectable: true,
            items: [
              { index: 0, prompt: 'eid sale A', ok: true, image: image(1) },
              { index: 1, prompt: 'eid sale B', ok: true, image: image(2) },
            ],
          },
        ],
      },
    };

    async function pick(message: string, before: unknown[]) {
      const h = makeHarness([...textDeltas('Great pick.'), DONE_EVENT], {
        messages: [
          ...before,
          { role: 'user', content: message, metadata: null },
        ],
      });
      await collect(
        h.service.streamMessage(
          { conversationId: CONVERSATION_ID, userId: USER_ID, message },
          new AbortController().signal,
        ) as AsyncGenerator<unknown, void, unknown>,
      );
      return h;
    }

    it("tells the model which Library item the user's pick is", async () => {
      const message = `Use this image in a post:\n1. ${image(2).url}`;
      const h = await pick(message, [checkpoint]);
      const input = h.runInputs[0] as unknown as { userMessage: string };
      expect(input.userMessage.startsWith(message)).toBe(true);
      expect(input.userMessage).toContain('libraryItemId lib-2');
      expect(input.userMessage).not.toContain('lib-1');
      // The user's own words are saved as typed, without the note.
      const userRow = h.addMessage.mock.calls.find((c) => c[1] === 'user');
      expect(userRow?.[2]).toBe(message);
    });

    it('an ordinary message gets no note', async () => {
      const h = await pick('make it brighter', [checkpoint]);
      const input = h.runInputs[0] as unknown as { userMessage: string };
      expect(input.userMessage).toBe('make it brighter');
    });

    it('a past pick still names its item, and past pictures list their ids', async () => {
      const h = await pick('now schedule it', [
        checkpoint,
        {
          role: 'user',
          content: `Use this image in a post:\n1. ${image(1).url}`,
          metadata: null,
        },
      ]);
      const history = h.runInputs[0].history ?? [];
      const pastPick = history.find((t) => t.content.includes(image(1).url));
      expect(pastPick?.content).toContain('libraryItemId lib-1');
      const reply = history.find((t) => t.role === 'assistant');
      expect(reply?.content).toContain(
        '1. libraryItemId lib-1 ("eid sale A"); 2. libraryItemId lib-2 ("eid sale B")',
      );
    });
  });

  describe('the bridges', () => {
    function scripted(
      h: Harness,
      events: Array<{ event: string; data: Record<string, unknown> }>,
    ) {
      jest
        .spyOn(h.service, 'streamMessage')
        // eslint-disable-next-line @typescript-eslint/require-await -- scripted events, nothing to await
        .mockImplementation(async function* () {
          for (const ev of events) yield ev as never;
        } as never);
    }
    const planResult = (status: string) => ({
      event: 'tool_result',
      data: {
        id: 'x',
        tool: 'update_plan',
        output: [{ type: 'text', text: JSON.stringify(plan(status)) }],
        isError: false,
      },
    });

    it('append the LAST plan once, as a text checklist', async () => {
      const h = makeHarness([DONE_EVENT]);
      scripted(h, [
        planResult('active'),
        planResult('blocked'),
        {
          event: 'message_complete',
          data: { content: 'Which one?', messageId: 'm' },
        },
      ]);
      const out = await h.service.runHeadlessTurn({
        conversationId: CONVERSATION_ID,
        userId: USER_ID,
        message: 'make me an Instagram post',
      });
      expect(out.text).toBe(
        'Which one?\n\nInstagram post\n✓ Check the rules\n→ Pick an image',
      );
      expect(out.text.match(/Instagram post/g)).toHaveLength(1);
    });

    it('send no checklist when there was no plan', async () => {
      const h = makeHarness([DONE_EVENT]);
      scripted(h, [
        { event: 'message_complete', data: { content: 'Hi.', messageId: 'm' } },
      ]);
      const out = await h.service.runHeadlessTurn({
        conversationId: CONVERSATION_ID,
        userId: USER_ID,
        message: 'hi',
      });
      expect(out.text).toBe('Hi.');
    });
  });
});
