import { Injectable } from '@nestjs/common';
import { GroqService } from './groq.service';
import { AiTextService } from './ai-text.service';
import { CLAUDE_FAST_MODEL, ClaudeTextService } from './claude-text.service';
import { toPlainText } from './lib/plain-text';
import { AiTokenService, TokenDeductResult } from './services/ai-token.service';
import type { Platform, Tone } from './dto/ai.dto';
import { BrandVoiceService } from '../brand-voice/brand-voice.service';
import {
  brandVoicePrompt,
  hashtagsWanted,
} from '../brand-voice/lib/brand-voice-prompt';

/**
 * The model the composer's writing routes run on (improve, translate,
 * caption, hashtags, repurpose, caption variants, per-channel) when
 * ANTHROPIC_API_KEY is set. Provisional: an A/B against Sonnet is running.
 */
export const REWRITE_MODEL = CLAUDE_FAST_MODEL;

/**
 * What a call's `ai_usage_log.platform` (varchar 30) records for a list of
 * platforms: the one platform, or `multi`. `platforms.join(',')` overflowed
 * the column at four platforms, and the insert threw AFTER the credits were
 * taken: the person was charged and got a 500.
 */
export function usageLogPlatform(platforms: readonly string[]): string {
  return platforms.length === 1 ? platforms[0] : 'multi';
}

export interface GeneratePerChannelInput {
  description: string;
  platforms: Platform[];
  tone?: Tone;
  includeHashtags?: boolean;
}

export interface GenerateCaptionVariantsInput {
  description: string;
  platform: Platform;
  tone?: Tone;
  count: number;
}

export interface GenerateCaptionVariantsResult {
  variants: string[];
  usage: TokenDeductResult;
}

export interface PerChannelVariation {
  platform: Platform;
  text: string;
}

export interface GeneratePerChannelResult {
  variations: PerChannelVariation[];
  usage: TokenDeductResult;
}

/**
 * Orchestrates per-channel caption generation for the composer: one tailored
 * caption per platform, fanned out in parallel but metered as a SINGLE
 * billable AI operation (see AI_OPERATION_COSTS.generate_per_channel).
 */
@Injectable()
export class ComposerAiService {
  constructor(
    private readonly groq: GroqService,
    private readonly aiText: AiTextService,
    private readonly aiTokens: AiTokenService,
    private readonly brandVoice: BrandVoiceService,
    private readonly claude: ClaudeTextService,
  ) {}

  /**
   * Claude when ANTHROPIC_API_KEY is set; AiTextService (Gemini, then Groq)
   * only when it is not. Always plain text: networks publish Markdown as is.
   */
  private async write(
    system: string,
    user: string,
    opts: { maxTokens?: number } = {},
  ): Promise<string> {
    // `maxTokens` is the fallback's budget. Claude keeps its own default:
    // its thinking counts against max_tokens, so a small budget truncates.
    const raw = this.claude.isReady()
      ? await this.claude.complete(system, user, { model: REWRITE_MODEL })
      : await this.aiText.complete(system, user, opts);
    return toPlainText(raw).trim();
  }

  async generatePerChannel(
    workspaceId: string,
    userId: string,
    input: GeneratePerChannelInput,
  ): Promise<GeneratePerChannelResult> {
    const { description, platforms, tone, includeHashtags } = input;

    // One read for the whole fan-out, before metering: a voice read is never
    // charged, and never fails.
    const source = await this.brandVoice.loadPromptSource(workspaceId);

    const { result, usage } = await this.aiTokens.executeWithTokens(
      workspaceId,
      userId,
      'generate_per_channel',
      usageLogPlatform(platforms),
      `Per-channel: ${description.substring(0, 80)}`,
      async () => {
        const variations = await Promise.all(
          platforms.map(async (platform) => {
            const { system, user } = this.groq.buildCaptionPrompt({
              description,
              platform,
              tone,
              // The request wins; otherwise the voice decides (undefined with
              // no voice, which the prompt reads as "no hashtags", as before).
              includeHashtags: includeHashtags ?? hashtagsWanted(source.voice),
              includeCta: true,
              // Each channel gets its own tweak.
              voice: brandVoicePrompt({ ...source, platform }),
            });
            const text = await this.write(system, user);
            return { platform, text };
          }),
        );
        return {
          result: { variations },
          outputLength: variations.map((v) => v.text).join('').length,
        };
      },
    );

    return { ...result, usage };
  }

  /**
   * Generate `count` distinct captions from one idea, on Claude (or
   * AiTextService, Gemini then Groq, without the key) for quality — unlike the
   * Groq-only GroqService.generateCaptionVariants. Metered as one billable
   * unit regardless of count.
   */
  async generateCaptionVariants(
    workspaceId: string,
    userId: string,
    input: GenerateCaptionVariantsInput,
  ): Promise<GenerateCaptionVariantsResult> {
    const { description, platform, tone, count } = input;

    const source = await this.brandVoice.loadPromptSource(workspaceId);
    const voice = brandVoicePrompt({ ...source, platform });

    const { result, usage } = await this.aiTokens.executeWithTokens(
      workspaceId,
      userId,
      'generate_caption_variants',
      platform,
      `${count} caption(s) for: ${description.substring(0, 80)}`,
      async () => {
        const { system, user } = this.groq.buildCaptionVariantsPrompt({
          description,
          platform,
          tone,
          count,
          voice,
        });
        // ~400 tokens headroom per caption so long platforms don't truncate.
        const raw = await this.write(system, user, {
          maxTokens: Math.min(4096, 512 + count * 400),
        });
        const variants = this.groq
          .parseNumberedList(raw, count)
          .map((v) => toPlainText(v).trim());
        return {
          result: { variants },
          outputLength: variants.join('').length,
        };
      },
    );

    return { ...result, usage };
  }
}
