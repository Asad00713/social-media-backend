import { Logger } from '@nestjs/common';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { stampPendingAction } from './confirm';
import { redactSecrets, redactSecretsDeep } from './redact-secrets';
import {
  checkpointRefusal,
  recordToolOutcome,
  withFinishInstruction,
} from '../services/plan-continuation';

/**
 * Running one tool, the same way for every runtime.
 *
 * The Agent SDK reaches a tool through its MCP wrapper; the Messages-API
 * runtime calls it directly. Both must produce the SAME result, because what a
 * tool returns is not just data — a confirm card is only honoured if it was
 * stamped with the tool and arguments that produced it, and an error has to
 * come back as a RESULT the model can read rather than an exception that ends
 * the turn. Two copies of that would drift the first time one was changed.
 */

/**
 * Every tool call, with the arguments the MODEL chose.
 *
 * Two runs of the same question returned different answers — one of them
 * wrong — and the transcript alone could not say why: the model may have
 * passed a date range it invented, or read a correct result wrongly. Those
 * need opposite fixes, so the arguments have to be on the record before
 * anyone reasons about a cause.
 */
const toolLogger = new Logger('MaestroToolCall');

/** Enough of a result to tell "read it wrong" from "asked the wrong thing". */
export function outcomeOf(data: unknown): string {
  if (data === null || typeof data !== 'object') return typeof data;
  const payload = data as Record<string, unknown>;
  const body = (
    payload.kind === 'refs' && payload.data && typeof payload.data === 'object'
      ? payload.data
      : payload
  ) as Record<string, unknown>;

  const parts: string[] = [];
  const range = body.range as Record<string, unknown> | undefined;
  if (range && typeof range.label === 'string') {
    parts.push(`range="${range.label}"`);
  }
  for (const key of [
    'total',
    'showing',
    'upcomingCount',
    'alreadyOutCount',
    'postsOutsideThisWindow',
  ]) {
    if (typeof body[key] === 'number')
      parts.push(`${key}=${String(body[key])}`);
  }
  return parts.length ? parts.join(' ') : 'ok';
}

/** One picture a tool hands the MODEL (view_media), base64 encoded. */
export interface ToolImage {
  mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
  /** Base64 of the bytes. */
  data: string;
}

/**
 * A tool result that also carries pictures for the model to look at.
 *
 * `data` is the ordinary JSON result (what the chat, the logs and the
 * persistence see); `images` go to the model ONLY, as image content blocks
 * next to that JSON in the tool_result. They are never put in an AgentEvent,
 * so no base64 ever reaches the SSE stream, the message metadata or a log.
 */
export class ToolResultWithImages {
  constructor(
    readonly data: unknown,
    readonly images: readonly ToolImage[],
  ) {}
}

/** What a tool produced: JSON text for the model, plus whether it failed. */
export interface ToolOutcome {
  text: string;
  isError: boolean;
  /** Pictures for the model, after the text (see ToolResultWithImages). */
  images?: ToolImage[];
}

/**
 * Run one tool and render its outcome for the model.
 *
 * A thrown error is caught and returned as `isError` text rather than
 * propagated: the model can read "that channel does not exist" and try
 * something else, where an exception would abandon the turn mid-answer.
 */
export async function runTool(
  def: AgentToolDefinition,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  // The model's own arguments, before anything defaults them — this is
  // the line that says whether a wrong answer came from a wrong question.
  toolLogger.debug(`${def.name} args=${JSON.stringify(args)}`);
  // A long task waiting on the user runs nothing but update_plan
  // (plan-continuation.ts). Not recorded: the turn's state is unchanged.
  const refusal = checkpointRefusal(ctx.turn, def.name);
  if (refusal) {
    toolLogger.debug(`${def.name} -> refused at a checkpoint`);
    return { text: JSON.stringify(refusal), isError: false };
  }
  try {
    const raw = await def.handler(args, ctx);
    // Pictures ride beside the JSON, never inside it (redaction would walk
    // megabytes of base64, and the JSON is what the chat and logs see).
    const withImages = raw instanceof ToolResultWithImages ? raw : null;
    // Credentials are stripped BEFORE the card is stamped: the stamp carries
    // the model's own args, which the approval path re-runs unchanged.
    const data = stampPendingAction(
      redactSecretsDeep(withImages ? withImages.data : raw),
      def.name,
      args,
    );
    toolLogger.debug(`${def.name} -> ${outcomeOf(data)}`);
    // The plan, a pending question and a failure, for the check that runs
    // when the model stops (plan-continuation.ts).
    recordToolOutcome(ctx, def.name, data, false);
    return {
      text: JSON.stringify(withFinishInstruction(ctx.turn, data)),
      isError: false,
      ...(withImages?.images.length ? { images: [...withImages.images] } : {}),
    };
  } catch (err) {
    toolLogger.warn(`${def.name} failed: ${String(err)}`);
    recordToolOutcome(ctx, def.name, null, true);
    return {
      text: JSON.stringify({
        // A provider error can quote its request URL, token and all.
        error:
          err instanceof Error ? redactSecrets(err.message) : 'Tool failed',
      }),
      isError: true,
    };
  }
}
