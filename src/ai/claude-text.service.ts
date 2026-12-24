import {
  BadGatewayException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Anthropic from '@anthropic-ai/sdk';

/** Cheap and fast: the composer's text actions. */
export const CLAUDE_FAST_MODEL = 'claude-haiku-5-5';
/** Where quality matters more than cost: describing a photo. */
export const CLAUDE_VISION_MODEL = 'claude-sonnet-5-5';

/**
 * The model that writes the multi-channel captions. The owner chose Haiku 5.5
 * for launch (2026-12-12): write_channels is priced for it. Switching to
 * Sonnet 5.5 means re-pricing write_channels and setting the fallbacks below
 * to ['claude-sonnet-5'] (the only array target Sonnet 5.5 accepts).
 */
export const CAPTION_WRITER_MODEL = CLAUDE_FAST_MODEL;
/**
 * Where a policy refusal is retried, server-side, in the same call. Empty on
 * Haiku 5.5: it has no server-side fallback, so the plain endpoint is used.
 */
export const CAPTION_WRITER_FALLBACKS: string[] = [];
/** Short creative writing: low effort keeps thinking (billed as output) small. */
export const CAPTION_WRITER_EFFORT = 'low' as const;

/** The image formats the Messages API accepts as an image block. */
export const CLAUDE_IMAGE_TYPES = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
] as const;
export type ClaudeImageType = (typeof CLAUDE_IMAGE_TYPES)[number];

export function isClaudeImageType(mime: string): mime is ClaudeImageType {
  return (CLAUDE_IMAGE_TYPES as readonly string[]).includes(mime);
}

interface CompleteOptions {
  model?: string;
  maxTokens?: number;
}

export type ClaudeEffort = 'low' | 'medium' | 'high';

export interface GenerateOptions extends CompleteOptions {
  /** Defaults to `low`, as every composer action has always run. */
  effort?: ClaudeEffort;
  /**
   * Models the API retries a policy refusal on, server-side, in the same
   * call (beta). Only Sonnet and Opus have this; Haiku has no fallback.
   */
  fallbackModels?: string[];
  /** A per-attempt deadline. A timed call is not retried unless asked. */
  timeoutMs?: number;
  /** SDK retries (429, 529, timeouts). Default: the SDK's 2; 0 with a timeout. */
  maxRetries?: number;
  /** Structured outputs: the reply is JSON matching this schema. */
  jsonSchema?: Record<string, unknown>;
  /**
   * Sends `thinking: { type: 'disabled' }`. For replies of a few tokens,
   * where thinking (counted against `max_tokens`) would leave no room for the
   * text. Haiku 5.5 accepts it at effort `high` or below; Sonnet and Opus 5.5+
   * reject it, so never set it with those.
   */
  disableThinking?: boolean;
}

/** A reply with what it cost, for `ai_usage_log`. */
export interface ClaudeReply {
  text: string;
  inputTokens: number;
  outputTokens: number;
  /** The model that answered (a fallback, if one ran). */
  model: string;
}

/** The server-side fallback beta that takes the `fallbacks` array. */
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/**
 * Single-shot Claude completions through the Messages API (never the Agent
 * SDK). One system prompt written in code, one user turn carrying the
 * caller's text as data — no conversation, no tools.
 *
 * Effort is `low`: these are short rewrites and one-line descriptions, and
 * the 5.5 models think by default. `max_tokens` has headroom for that
 * thinking, which counts against it. No `temperature`: the 5.5 models reject
 * non-default sampling values.
 */
@Injectable()
export class ClaudeTextService {
  private readonly logger = new Logger(ClaudeTextService.name);
  private readonly client: Anthropic | null;

  constructor(config: ConfigService) {
    const apiKey = config.get<string>('ANTHROPIC_API_KEY');
    this.client = apiKey ? new Anthropic({ apiKey }) : null;
    if (!apiKey) {
      this.logger.warn(
        'No ANTHROPIC_API_KEY - composer AI falls back to Gemini/Groq',
      );
    }
  }

  isReady(): boolean {
    return this.client !== null;
  }

  async complete(
    system: string,
    user: string,
    opts: CompleteOptions = {},
  ): Promise<string> {
    return (await this.generate(system, user, opts)).text;
  }

  /**
   * `complete` with the knobs the multi-channel writer needs, returning the
   * API token usage too. With no options it sends exactly what `complete`
   * always sent.
   */
  async generate(
    system: string,
    user: string,
    opts: GenerateOptions = {},
  ): Promise<ClaudeReply> {
    const response = await this.send(
      {
        model: opts.model ?? CLAUDE_FAST_MODEL,
        max_tokens: opts.maxTokens ?? 4096,
        system,
        messages: [{ role: 'user', content: user }],
        ...(opts.disableThinking
          ? { thinking: { type: 'disabled' as const } }
          : {}),
      },
      opts,
    );
    return {
      text: textOf(response.content),
      inputTokens: response.usage?.input_tokens ?? 0,
      outputTokens: response.usage?.output_tokens ?? 0,
      model: response.model,
    };
  }

  async describeImage(
    system: string,
    user: string,
    image: { mimeType: ClaudeImageType; data: string },
    opts: CompleteOptions = {},
  ): Promise<string> {
    const response = await this.send({
      model: opts.model ?? CLAUDE_VISION_MODEL,
      max_tokens: opts.maxTokens ?? 2048,
      system,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: image.mimeType,
                data: image.data,
              },
            },
            { type: 'text', text: user },
          ],
        },
      ],
    });
    return textOf(response.content);
  }

  private async send(
    params: Omit<Anthropic.MessageCreateParamsNonStreaming, 'output_config'>,
    opts: GenerateOptions = {},
  ): Promise<SentMessage> {
    if (!this.client) {
      throw new ServiceUnavailableException('AI is not configured');
    }
    const output_config = {
      effort: opts.effort ?? 'low',
      ...(opts.jsonSchema
        ? { format: { type: 'json_schema' as const, schema: opts.jsonSchema } }
        : {}),
    };
    const requestOptions =
      opts.timeoutMs !== undefined
        ? { timeout: opts.timeoutMs, maxRetries: opts.maxRetries ?? 0 }
        : opts.maxRetries !== undefined
          ? { maxRetries: opts.maxRetries }
          : undefined;

    const response: SentMessage = opts.fallbackModels?.length
      ? await this.client.beta.messages.create(
          {
            ...(params as Anthropic.Beta.MessageCreateParamsNonStreaming),
            output_config,
            betas: [FALLBACK_BETA],
            fallbacks: opts.fallbackModels.map((model) => ({ model })),
          },
          requestOptions,
        )
      : await this.client.messages.create(
          { ...params, output_config },
          requestOptions,
        );
    // With fallbacks, a refusal here means every model in the chain refused.
    if (response.stop_reason === 'refusal') {
      throw new BadGatewayException('Maestro could not help with this one.');
    }
    return response;
  }
}

/** What both endpoints return that we read. */
interface SentMessage {
  stop_reason: string | null;
  model: string;
  usage?: { input_tokens: number; output_tokens: number } | null;
  content: ReadonlyArray<{ type: string; text?: string }>;
}

function textOf(content: SentMessage['content']): string {
  return content
    .map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
    .join('')
    .trim();
}
