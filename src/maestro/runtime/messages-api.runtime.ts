import { attachmentNote, isContentBlockAttachment } from './attachment-content';
import { Injectable, Logger } from '@nestjs/common';
import {
  fetchPublicMedia,
  MAX_IMAGE_BYTES,
} from '../../common/net/public-fetch';
import { attachmentRefusal } from '../../common/net/attachment-refusal';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type {
  AgentEvent,
  AgentRunInput,
  AgentRuntime,
  AgentToolDefinition,
} from '../maestro.types';
import { runTool } from '../tools/run-tool';
import { MAESTRO_API_RUNTIME_KEY_ENV } from '../auth/agent-auth';
import { isQuestionOutput, queuedMessageText } from './queued-messages';
import { planContinuationReason } from '../services/plan-continuation';

/**
 * Messages-API adapter for the `AgentRuntime` port.
 *
 * The Agent SDK runs Maestro by spawning a `claude` binary per turn; this one
 * talks to the Messages API over HTTP from inside this process. Same port, same
 * `AgentEvent` stream, same tools — so the panel cannot tell them apart, which
 * is the point: the two run side by side until this one is proven equal.
 *
 * What the SDK gave us for free and is written out by hand here:
 *   - the agentic loop (call tools, feed results back, ask again)
 *   - assembling streamed deltas into the assistant turn that gets replayed
 *   - a cost figure (the API reports tokens; the SDK reported dollars)
 */

/**
 * Extended thinking, on — the SDK enables it, so leaving it off here would
 * make the two tabs answer differently on exactly the hard questions the
 * comparison is meant to settle. Thinking tokens are billed like output.
 */
const THINKING_BUDGET_TOKENS = 4000;

/**
 * Room for the answer plus the thinking that precedes it. Must exceed the
 * thinking budget or the API rejects the request.
 */
const MAX_OUTPUT_TOKENS = 16000;

/** Per-million-token prices, for the dollar figure the SDK used to hand us. */
const PRICING: Record<string, { input: number; output: number }> = {
  'claude-opus-4': { input: 15, output: 75 },
  'claude-sonnet-4': { input: 3, output: 15 },
  'claude-haiku-4': { input: 0.8, output: 4 },
};

/** Charge by model family, so a dated snapshot id still prices correctly. */
function priceFor(model: string): { input: number; output: number } {
  const hit = Object.keys(PRICING).find((prefix) => model.startsWith(prefix));
  if (hit) return PRICING[hit];
  if (model.includes('opus')) return PRICING['claude-opus-4'];
  if (model.includes('haiku')) return PRICING['claude-haiku-4'];
  return PRICING['claude-sonnet-4'];
}

function costUsd(model: string, inputTokens: number, outputTokens: number) {
  const p = priceFor(model);
  return (inputTokens * p.input + outputTokens * p.output) / 1_000_000;
}

/**
 * A tool's Zod raw shape, as the JSON Schema the Messages API expects.
 *
 * Tools are authored as `{ field: z.string()… }` for the SDK, which does this
 * conversion internally. `z.object` wraps the shape so descriptions, optionals
 * and enums all survive — the model reads those, so losing them would quietly
 * make it worse at choosing arguments.
 */
function toInputSchema(tool: AgentToolDefinition): Anthropic.Tool.InputSchema {
  const shape = tool.inputSchema as z.ZodRawShape;
  const schema = z.toJSONSchema(z.object(shape), { io: 'input' });
  return schema as Anthropic.Tool.InputSchema;
}

@Injectable()
export class MessagesApiRuntime implements AgentRuntime {
  private readonly logger = new Logger(MessagesApiRuntime.name);

  async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    // Subscription mode strips ANTHROPIC_API_KEY so the SDK subprocess uses
    // Claude Code's OAuth — but this runtime has no OAuth path, so it falls
    // back to the key parked aside for exactly this case.
    const apiKey =
      input.env?.ANTHROPIC_API_KEY ?? input.env?.[MAESTRO_API_RUNTIME_KEY_ENV];
    if (!apiKey) {
      yield {
        type: 'error',
        message:
          'Maestro is not configured: the API runtime needs an Anthropic API key.',
      };
      return;
    }

    const client = new Anthropic({ apiKey });
    const toolsByName = new Map(input.tools.map((t) => [t.name, t]));
    const tools: Anthropic.Tool[] = input.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: toInputSchema(t),
    }));
    // Cache everything up to and including the tool list.
    //
    // Caching is a prefix match rendered tools -> system -> messages, so one
    // breakpoint on the LAST tool covers all of them. The list is built the
    // same way, in the same order, on every turn, so the bytes match and the
    // whole block reads from cache.
    //
    // This pays for itself inside a single user turn, never mind across a
    // conversation: the loop below runs up to `maxTurns` times, and every
    // pass resends all of these definitions.
    const lastTool = tools[tools.length - 1];
    if (lastTool) {
      lastTool.cache_control = { type: 'ephemeral' };
    }

    let messages: Anthropic.MessageParam[];
    try {
      messages = await this.buildMessages(input);
    } catch (err) {
      this.logger.error(`Failed to load attachments: ${err}`);
      yield {
        type: 'error',
        message:
          "I couldn't read one of your attached files. Please re-upload and try again.",
      };
      return;
    }

    // Usage accumulates across the loop: one user turn can be several API
    // calls, and the user is billed for the turn, not for each round trip.
    let inputTokens = 0;
    let outputTokens = 0;
    const maxTurns = input.maxTurns ?? 8;
    // Tool calls so far this turn: a queued message picked up after them is
    // placed by the index of the last one (`queued_message_taken.at`).
    let toolCalls = 0;
    // At most one "finish your plan" nudge per turn.
    let nudged = false;

    try {
      for (let turn = 0; turn < maxTurns; turn++) {
        const stream = client.messages.stream(
          {
            model: input.model,
            max_tokens: MAX_OUTPUT_TOKENS,
            system: this.systemBlocks(input),
            messages,
            tools,
            thinking: {
              type: 'enabled',
              budget_tokens: THINKING_BUDGET_TOKENS,
            },
          },
          { signal: input.abortController?.signal },
        );

        for await (const event of stream) {
          if (event.type !== 'content_block_delta') continue;
          const delta = event.delta;
          if (delta.type === 'text_delta') {
            yield { type: 'text_delta', text: delta.text };
          } else if (delta.type === 'thinking_delta') {
            yield { type: 'thinking_delta', text: delta.thinking };
          }
        }

        const reply = await stream.finalMessage();
        // ⚠ `input_tokens` counts only what came AFTER the last cache
        // breakpoint. This runtime marks a breakpoint (`cache_control` above),
        // so the whole cached prefix is reported in its own two fields
        // instead — leaving them out undercounted every round after the first,
        // which on this path is most of the prompt. Priced the same as plain
        // input here because our credits are flat internal units rather than
        // pass-through Anthropic cost.
        inputTokens +=
          reply.usage.input_tokens +
          (reply.usage.cache_read_input_tokens ?? 0) +
          (reply.usage.cache_creation_input_tokens ?? 0);
        outputTokens += reply.usage.output_tokens;

        // Report the running spend before deciding whether the turn is over.
        //
        // A turn the user STOPS never reaches the `done` below, and the tokens
        // above were spent at Anthropic either way — so the service is told as
        // the cost accrues, and can charge a stopped turn what it really used.
        // Cumulative, so a consumer assigns rather than adds.
        yield {
          type: 'usage',
          usage: {
            inputTokens,
            outputTokens,
            costUsd: costUsd(input.model, inputTokens, outputTokens),
          },
        };

        const toolUses = reply.content.filter(
          (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use',
        );

        if (toolUses.length === 0) {
          // Stopped with its own plan unfinished and nothing waiting on the
          // user: sent back once to finish (plan-continuation.ts). Only when
          // a round is left to do it in; the nudge is a user message in the
          // model's transcript, never an event, so it is neither shown nor
          // stored.
          const reason = nudged ? null : planContinuationReason(input.ctx.turn);
          if (
            reason &&
            turn + 1 < maxTurns &&
            !input.abortController?.signal.aborted
          ) {
            nudged = true;
            this.logger.log(`plan unfinished at stop; sent back once`);
            messages.push({ role: 'assistant', content: reply.content });
            messages.push({
              role: 'user',
              content: [{ type: 'text', text: reason }],
            });
            yield { type: 'continuation' };
            continue;
          }
          yield {
            type: 'done',
            usage: {
              inputTokens,
              outputTokens,
              costUsd: costUsd(input.model, inputTokens, outputTokens),
            },
          };
          return;
        }

        // The assistant turn goes back verbatim — thinking blocks included.
        // The API rejects a tool result whose preceding thinking block was
        // dropped or altered, because it verifies the block's signature.
        messages.push({ role: 'assistant', content: reply.content });

        const results: Anthropic.ToolResultBlockParam[] = [];
        // A question card in this round ends the turn (see queued-messages.ts).
        let roundAsked = false;
        for (const use of toolUses) {
          yield {
            type: 'tool_call',
            id: use.id,
            name: use.name,
            input: use.input,
          };
          toolCalls++;

          const def = toolsByName.get(use.name);
          const outcome = def
            ? await runTool(
                def,
                use.input as Record<string, unknown>,
                input.ctx,
              )
            : {
                text: JSON.stringify({ error: `Unknown tool ${use.name}` }),
                isError: true,
              };

          yield {
            type: 'tool_result',
            id: use.id,
            name: use.name,
            // Content blocks, not a bare string: the consumer digs the tool's
            // JSON out of a text block to find references, media, question
            // cards and web results. A string parses as none of those.
            output: [{ type: 'text', text: outcome.text }],
            isError: outcome.isError,
          };

          if (!outcome.isError && isQuestionOutput(outcome.text)) {
            roundAsked = true;
          }

          // Pictures a tool returned (view_media) go to the model as image
          // blocks after the JSON; the event above carries the text only.
          const images = outcome.images ?? [];
          results.push({
            type: 'tool_result',
            tool_use_id: use.id,
            content: images.length
              ? [
                  { type: 'text', text: outcome.text },
                  ...images.map((img) => ({
                    type: 'image' as const,
                    source: {
                      type: 'base64' as const,
                      media_type: img.mediaType,
                      data: img.data,
                    },
                  })),
                ]
              : outcome.text,
            ...(outcome.isError ? { is_error: true } : {}),
          });
        }

        // Mid-turn pickup: what the user typed while these tools ran goes to
        // the model in the SAME user message as their results, after them
        // (the API wants tool_result blocks first), so the next call sees it.
        //
        // Only when there IS a next call: on the last allowed round nothing
        // would read it, and taking it would lose it. Never on a round that
        // asked a question: the turn is waiting on that answer.
        const content: Array<
          Anthropic.ToolResultBlockParam | Anthropic.TextBlockParam
        > = [...results];
        if (
          input.queue &&
          !roundAsked &&
          turn + 1 < maxTurns &&
          !input.abortController?.signal.aborted
        ) {
          for (const item of await input.queue.take()) {
            content.push({ type: 'text', text: queuedMessageText(item.text) });
            yield {
              type: 'queued_message_taken',
              id: item.id,
              text: item.text,
              at: toolCalls - 1,
            };
          }
        }

        messages.push({ role: 'user', content });
      }

      // Ran out of turns with tools still pending. Report what it cost rather
      // than throwing away a turn the user has already been charged for.
      this.logger.warn(`Hit maxTurns (${maxTurns}) without a final answer`);
      yield {
        type: 'done',
        usage: {
          inputTokens,
          outputTokens,
          costUsd: costUsd(input.model, inputTokens, outputTokens),
        },
      };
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
   * System prompt as content blocks.
   *
   * An array `systemPrompt` is kept as separate blocks rather than joined: the
   * static product knowledge is the same on every turn, and one block carries
   * a cache breakpoint that covers everything before it.
   */
  private systemBlocks(input: AgentRunInput): Anthropic.TextBlockParam[] {
    const parts = Array.isArray(input.systemPrompt)
      ? input.systemPrompt
      : [input.systemPrompt];
    const blocks: Anthropic.TextBlockParam[] = parts
      .filter((text) => text && text.trim())
      .map((text) => ({ type: 'text' as const, text }));

    // The second breakpoint, at the end of the STABLE part of the prompt.
    //
    // Everything up to it is stable for this conversation: the product
    // knowledge is a constant, and the tone and policy blocks are resolved
    // once per turn from settings that rarely change. The transcript that
    // follows is different on every call, so it is deliberately left
    // uncached — marking it would write a new cache entry per turn and
    // never read one back.
    //
    // The LAST block is today's date, which changes once a day. Marking that
    // one would move the breakpoint onto text that is new every midnight, so
    // the first turn of every day would write a fresh entry and read nothing
    // back. Marking the one before it keeps the whole constant prefix
    // cacheable and lets the date ride along uncached — a few dozen tokens.
    const breakpointIndex =
      blocks.length > 1 ? blocks.length - 2 : blocks.length - 1;
    const marked = blocks[breakpointIndex];
    if (marked) {
      marked.cache_control = { type: 'ephemeral' };
    }
    return blocks;
  }

  /**
   * Prior turns, then this one.
   *
   * History is replayed as real `messages` rather than pasted into the system
   * prompt the way the SDK adapter has to. This is the more faithful shape —
   * the model sees who said what — and it is free here because the Messages API
   * takes the whole transcript on every call anyway.
   */
  private async buildMessages(
    input: AgentRunInput,
  ): Promise<Anthropic.MessageParam[]> {
    const messages: Anthropic.MessageParam[] = input.history
      .filter((turn) => turn.content && turn.content.trim())
      .map((turn) => ({ role: turn.role, content: turn.content }));

    const content: Anthropic.ContentBlockParam[] = [];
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
          source: {
            type: 'base64',
            media_type: att.mediaType as 'image/png',
            data,
          },
        });
      }
    }

    // The model SEES the images/PDFs (above) but not their URLs. Surface the
    // URLs as a text note so it can FORWARD an attachment to a send/post tool
    // when asked (e.g. "post the image I attached to #general").
    const note = attachmentNote(input.attachments ?? []);
    if (note) content.push({ type: 'text', text: note });

    // Never send an empty content array.
    if (content.length === 0) {
      content.push({ type: 'text', text: input.userMessage || '' });
    }

    messages.push({ role: 'user', content });
    return messages;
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
}
