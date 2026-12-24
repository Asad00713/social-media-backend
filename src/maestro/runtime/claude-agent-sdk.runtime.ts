import { attachmentNote, isContentBlockAttachment } from './attachment-content';
import { Injectable, Logger } from '@nestjs/common';
import {
  fetchPublicMedia,
  MAX_IMAGE_BYTES,
} from '../../common/net/public-fetch';
import { attachmentRefusal } from '../../common/net/attachment-refusal';
import type {
  AgentEvent,
  AgentRunInput,
  AgentRuntime,
  ToolResultContent,
} from '../maestro.types';
import {
  buildMcpServer,
  MCP_SERVER_NAME,
  toQualifiedToolName,
  stripQualifiedToolName,
} from '../tools/build-mcp-server';

type AgentSdk = typeof import('@anthropic-ai/claude-agent-sdk');

/**
 * The text blocks of a tool_result's content, as the event carries them.
 * A bare string (the SDK may flatten a one-block result) becomes one block.
 */
export function textBlocksOf(content: unknown): ToolResultContent {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  return content
    .filter(
      (b): b is { type: 'text'; text: string } =>
        Boolean(b) &&
        typeof b === 'object' &&
        (b as { type?: unknown }).type === 'text' &&
        typeof (b as { text?: unknown }).text === 'string',
    )
    .map((b) => ({ type: 'text' as const, text: b.text }));
}

let sdkPromise: Promise<AgentSdk> | null = null;

/** How the SDK is reached. Swappable for tests — see below. */
let loadSdkImpl: () => Promise<AgentSdk> = () =>
  import('@anthropic-ai/claude-agent-sdk');

/**
 * Lazy ESM import. The Agent SDK is ESM-only (`"type": "module"`); NestJS
 * compiles to CommonJS, so a static `import` would emit a `require()` and crash
 * at runtime. With `module: nodenext`, TypeScript preserves this dynamic
 * `import()` as a real runtime import. Cached after first load.
 */
function loadSdk(): Promise<AgentSdk> {
  if (!sdkPromise) {
    sdkPromise = loadSdkImpl();
  }
  return sdkPromise;
}

/**
 * Swap the SDK loader. Tests only.
 *
 * A dynamic `import()` cannot be intercepted by `jest.mock` without
 * `--experimental-vm-modules`, which is why this adapter had no tests at all —
 * and why a `tool_result` that carried no tool name went unnoticed until it
 * showed up as a step timeline that never stopped spinning. A seam here is
 * cheaper than that.
 *
 * Pass `null` to restore the real loader.
 */
export function __setSdkLoaderForTests(
  loader: (() => Promise<AgentSdk>) | null,
): void {
  sdkPromise = null;
  loadSdkImpl = loader ?? (() => import('@anthropic-ai/claude-agent-sdk'));
}

/**
 * Claude Agent SDK adapter for the `AgentRuntime` port. Translates SDK messages
 * into the normalized `AgentEvent` stream. Built-in FS/Bash/Web tools are
 * disabled (`tools: []`) and host `~/.claude` settings are ignored
 * (`settingSources: []`) so only our in-process `maestro` MCP tools are callable.
 */
@Injectable()
export class ClaudeAgentSdkRuntime implements AgentRuntime {
  private readonly logger = new Logger(ClaudeAgentSdkRuntime.name);

  async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    let sdk: AgentSdk;
    try {
      sdk = await loadSdk();
    } catch (err) {
      this.logger.error(`Failed to load Agent SDK: ${err}`);
      yield { type: 'error', message: 'Agent runtime unavailable' };
      return;
    }

    const mcpServer = buildMcpServer(sdk, input.tools, input.ctx);
    const allowedTools = input.tools.map((t) => toQualifiedToolName(t.name));

    // With attachments we must use the SDK's streaming-input mode (an async
    // iterable of user messages) to send image/document content blocks — the
    // single-string `prompt` form supports text only. No attachments → keep the
    // plain string form so the common text path is unchanged.
    type QueryPrompt = Parameters<typeof sdk.query>[0]['prompt'];
    let prompt: QueryPrompt = input.userMessage;
    if (input.attachments && input.attachments.length > 0) {
      try {
        prompt = (await this.buildMultimodalPrompt(input)) as QueryPrompt;
      } catch (err) {
        this.logger.error(`Failed to load attachments: ${err}`);
        yield {
          type: 'error',
          message:
            "I couldn't read one of your attached files. Please re-upload and try again.",
        };
        return;
      }
    }

    const conversation = sdk.query({
      prompt,
      options: {
        model: input.model,
        maxTurns: input.maxTurns ?? 8,
        tools: [], // disable ALL built-in FS/Bash/Web tools
        settingSources: [], // ignore host ~/.claude config (no dev MCP leakage)
        mcpServers: { [MCP_SERVER_NAME]: mcpServer },
        allowedTools,
        canUseTool: (toolName, toolInput) =>
          Promise.resolve(
            allowedTools.includes(toolName)
              ? { behavior: 'allow' as const, updatedInput: toolInput }
              : {
                  behavior: 'deny' as const,
                  message: `Tool ${toolName} is not permitted.`,
                },
          ),
        includePartialMessages: true,
        systemPrompt: this.composeSystemPrompt(input),
        permissionMode: 'default',
        abortController: input.abortController,
        env: input.env,
      },
    });

    // Which tool each call id belongs to.
    //
    // Anthropic's `tool_result` block carries only a `tool_use_id` — the name
    // lives on the `tool_use` block that opened the call. Without this the
    // result went out with an empty name, so a consumer could not tell WHICH
    // tool had finished: the panel's timeline left every step spinning
    // because nothing ever matched.
    const toolNameById = new Map<string, string>();

    // Spend so far, accrued across the turn's assistant messages.
    //
    // The `result` message at the end carries the turn's own total, but a turn
    // the user STOPS never reaches it — and the tokens were spent at Anthropic
    // either way. Tracking it as it accrues means a stopped turn can be
    // charged what it really cost instead of being guessed at or given away.
    //
    // ⚠ Input IS summed, deliberately. Each round is a separately-priced API
    // request, so re-sending the conversation really is paid for again —
    // Anthropic's own Agent SDK cost-tracking guidance accumulates per-step
    // `input_tokens` with `+=` for exactly this reason. Taking only the last
    // round's figure would UNDER-bill by every earlier round, worst on the
    // longest turns.
    //
    // ⚠ But the SAME message id can arrive more than once: when the model
    // calls several tools in one step, every assistant message of that step
    // shares an id and repeats that step's usage. Those are the one real
    // double-count, so each id is counted once.
    //
    // ⚠ `result.usage` (read by `done`) is the opposite case — the SDK has
    // already totalled it across steps, so that one is ASSIGNED, never added.
    let runningInput = 0;
    let runningOutput = 0;
    const meteredMessageIds = new Set<string>();

    try {
      for await (const message of conversation) {
        switch (message.type) {
          case 'stream_event': {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw stream event union
            const ev = message.event as any;
            if (ev?.type === 'content_block_delta') {
              const delta = ev.delta;
              if (delta?.type === 'text_delta') {
                yield { type: 'text_delta', text: delta.text };
              } else if (delta?.type === 'thinking_delta') {
                yield { type: 'thinking_delta', text: delta.thinking };
              }
            }
            break;
          }
          case 'assistant': {
            // Each assistant message reports the usage of the step that
            // produced it, and one turn holds several steps when tools run.
            // Counted once per message id: a step that called several tools
            // emits one message per tool, all carrying that step's usage.
            const used = message.message.usage;
            const msgId = message.message.id;
            if (used && msgId && !meteredMessageIds.has(msgId)) {
              meteredMessageIds.add(msgId);
              runningInput +=
                (used.input_tokens ?? 0) +
                // The cached prefix is carved OUT of `input_tokens` into its
                // own fields, so leaving these out undercounts the volume a
                // long turn really sent. Priced the same here because our
                // credits are flat internal units, not pass-through cost.
                (used.cache_read_input_tokens ?? 0) +
                (used.cache_creation_input_tokens ?? 0);
              runningOutput += used.output_tokens ?? 0;
              yield {
                type: 'usage',
                usage: {
                  inputTokens: runningInput,
                  outputTokens: runningOutput,
                  // Only the `result` message prices the turn. Until it
                  // arrives the cost is unknown, which is not the same as
                  // free — the token counts above are the real figure.
                  costUsd: 0,
                },
              };
            }
            for (const block of message.message.content) {
              if (block.type === 'tool_use') {
                const name = stripQualifiedToolName(block.name);
                toolNameById.set(block.id, name);
                yield {
                  type: 'tool_call',
                  id: block.id,
                  name,
                  input: block.input,
                };
              }
            }
            break;
          }
          case 'user': {
            const content = message.message.content;
            if (Array.isArray(content)) {
              for (const block of content) {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- tool_result block
                const b = block as any;
                if (b?.type === 'tool_result') {
                  const id = String(b.tool_use_id ?? '');
                  yield {
                    type: 'tool_result',
                    id,
                    // Resolved from the call that opened it — the result block
                    // itself has no name. Deleted as it is read: a call id is
                    // used once, and a turn with many tool calls would
                    // otherwise grow a map it never releases.
                    name: toolNameById.get(id) ?? '',
                    // Text blocks only: a view_media result also carries
                    // the pictures (base64) for the model, which must never
                    // reach the client stream, the metadata or a log.
                    output: textBlocksOf((b as { content?: unknown }).content),
                    isError: Boolean(b.is_error),
                  };
                  toolNameById.delete(id);
                }
              }
            }
            break;
          }
          case 'result': {
            if (message.subtype === 'success') {
              yield {
                type: 'done',
                usage: {
                  inputTokens: message.usage?.input_tokens ?? 0,
                  outputTokens: message.usage?.output_tokens ?? 0,
                  costUsd: message.total_cost_usd ?? 0,
                },
              };
            } else {
              yield {
                type: 'error',
                message: `Agent ended: ${message.subtype}`,
              };
            }
            break;
          }
          default:
            break;
        }
      }
    } catch (err) {
      if (input.abortController?.signal.aborted) return;
      this.logger.error(`Agent run error: ${err}`);
      yield {
        type: 'error',
        message: err instanceof Error ? err.message : 'Agent run failed',
      };
    }
  }

  /**
   * Build the SDK streaming-input prompt for a turn that has attachments. All
   * files are fetched + base64-encoded UP FRONT (so a fetch failure surfaces to
   * the caller as a clean error before the query starts), then a one-shot async
   * generator yields a single user message whose content is the text plus one
   * image/document block per attachment.
   */
  private async buildMultimodalPrompt(input: AgentRunInput) {
    const content: Array<Record<string, unknown>> = [];
    if (input.userMessage && input.userMessage.trim()) {
      content.push({ type: 'text', text: input.userMessage });
    }
    // Only images and PDFs become blocks; a video/audio/other file is never
    // fetched -- the note below names it instead (see attachment-content.ts).
    for (const att of (input.attachments ?? []).filter(
      isContentBlockAttachment,
    )) {
      const data = await this.fetchBase64(att.url);
      if (att.kind === 'pdf') {
        content.push({
          type: 'document',
          source: { type: 'base64', media_type: 'application/pdf', data },
        });
      } else {
        content.push({
          type: 'image',
          source: { type: 'base64', media_type: att.mediaType, data },
        });
      }
    }
    // The model SEES the images/PDFs (above) but not their URLs. Surface the
    // URLs as a text note so it can FORWARD an attachment to a send/post tool
    // when asked (e.g. "post the image I attached to #general").
    const note = attachmentNote(input.attachments ?? []);
    if (note) content.push({ type: 'text', text: note });
    // Never yield an empty content array.
    if (content.length === 0) {
      content.push({ type: 'text', text: input.userMessage || '' });
    }
    async function* once() {
      yield {
        type: 'user' as const,
        message: { role: 'user' as const, content },
      };
    }
    return once();
  }

  /**
   * Fetch an attachment URL and return its bytes as base64. The URL comes from
   * the request body, so it goes through the SSRF guard (public hosts only,
   * every redirect re-checked, body capped) rather than a bare fetch.
   */
  private async fetchBase64(url: string): Promise<string> {
    // A refused URL is a 400 with plain copy; other errors pass through.
    try {
      const res = await fetchPublicMedia(url, { maxBytes: MAX_IMAGE_BYTES });
      if (!res.ok) {
        throw new Error(`attachment fetch failed: ${res.status} ${url}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      return buf.toString('base64');
    } catch (err) {
      throw attachmentRefusal(err) ?? err;
    }
  }

  /**
   * Static system prompt + replayed history (stateless DB-replay). The Agent SDK
   * owns the live transcript within one query(); to give it memory across
   * separate HTTP turns without SDK session files, we inject prior turns as a
   * context block. Swappable later for a DB-backed SessionStore.
   */
  private composeSystemPrompt(input: AgentRunInput): string | string[] {
    const base = Array.isArray(input.systemPrompt)
      ? input.systemPrompt
      : [input.systemPrompt];
    if (input.history.length === 0) return base;

    const transcript = input.history
      .map((t) => `${t.role === 'user' ? 'User' : 'Maestro'}: ${t.content}`)
      .join('\n');
    return [...base, `## Conversation so far\n${transcript}`];
  }
}
