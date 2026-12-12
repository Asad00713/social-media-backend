import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Groq from 'groq-sdk';
import {
  SYSTEM_PROMPTS,
  USER_PROMPTS,
  PLATFORM_OPTIONS,
  TONE_OPTIONS,
  clampHashtagCount,
} from './prompts';
import { withBrandVoice } from '../brand-voice/lib/with-brand-voice';

export type Platform = (typeof PLATFORM_OPTIONS)[number];
export type Tone = (typeof TONE_OPTIONS)[number];

export interface GeneratePostOptions {
  topic: string;
  platform: Platform;
  tone?: Tone;
  additionalContext?: string;
}

export interface GenerateCaptionOptions {
  description: string;
  platform: Platform;
  tone?: Tone;
  includeHashtags?: boolean;
  includeCta?: boolean;
  /** The workspace's brand-voice block (`brandVoicePrompt`); '' or absent for none. */
  voice?: string;
}

export interface GenerateCaptionVariantsOptions {
  description: string;
  platform: Platform;
  count: number;
  tone?: Tone;
  /** The workspace's brand-voice block; '' or absent for none. */
  voice?: string;
}

export interface GenerateHashtagsOptions {
  topic: string;
  platform: Platform;
  count?: number;
}

export interface GenerateIdeasOptions {
  niche: string;
  platform: Platform;
  count?: number;
  contentType?: string;
}

export interface GenerateYouTubeMetadataOptions {
  videoDescription: string;
  targetAudience?: string;
}

export interface YouTubeMetadataResult {
  title: string;
  description: string;
  tags: string[];
}

export interface RepurposeContentOptions {
  originalContent: string;
  sourcePlatform: Platform;
  targetPlatform: Platform;
  /** The workspace's brand-voice block; '' or absent for none. */
  voice?: string;
}

export interface ImprovePostOptions {
  originalPost: string;
  platform: Platform;
  improvementFocus?: string;
  /** The workspace's brand-voice block; '' or absent for none. */
  voice?: string;
}

export interface GenerateThreadOptions {
  topic: string;
  platform: 'twitter' | 'threads';
  postCount?: number;
}

export interface GenerateBioOptions {
  description: string;
  platform: Platform;
  keywords?: string[];
}

export interface TranslateContentOptions {
  content: string;
  targetLanguage: string;
  platform?: Platform;
  /** Names to keep untranslated, e.g. the brand name. */
  keep?: string[];
}

export interface ContentIdea {
  title: string;
  description: string;
  format: string;
}

@Injectable()
export class GroqService {
  private readonly logger = new Logger(GroqService.name);
  private client: Groq | null = null;
  // Groq decommissioned llama-3.3-70b-versatile (404s). gpt-oss-120b is the
  // current strong general model on Groq (131k ctx). Overridable per-call.
  private readonly defaultModel = 'openai/gpt-oss-120b';

  constructor(private readonly configService: ConfigService) {
    const apiKey = this.configService.get<string>('GROQ_API_KEY');
    if (apiKey) {
      this.client = new Groq({ apiKey });
      this.logger.log('Groq client initialized');
    } else {
      this.logger.warn(
        'GROQ_API_KEY not configured - AI features will be unavailable',
      );
    }
  }

  /**
   * Check if the Groq service is ready
   */
  isReady(): boolean {
    return this.client !== null;
  }

  /**
   * Core method to generate completions
   */
  private async generateCompletion(
    systemPrompt: string,
    userPrompt: string,
    options?: {
      temperature?: number;
      maxTokens?: number;
      model?: string;
    },
  ): Promise<string> {
    if (!this.client) {
      throw new BadRequestException('Groq API is not configured');
    }

    const {
      temperature = 0.7,
      maxTokens = 1024,
      model = this.defaultModel,
    } = options || {};

    try {
      // Groq's gpt-oss models are reasoning models: without reasoning_effort
      // they spend the whole max_tokens budget on hidden reasoning and return
      // empty content (breaking small-budget calls like a 24-token title).
      // 'low' keeps reasoning minimal so short completions still yield real
      // text. (Ignored by non-reasoning models.) The field isn't in the SDK's
      // typed params yet, so extend the non-streaming param type locally.
      const completion = await this.client.chat.completions.create({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature,
        max_tokens: maxTokens,
        // reasoning_effort isn't in the SDK's typed params yet; cast the extra
        // field only, so the create() return stays a non-streaming completion.
        ...({ reasoning_effort: 'low' } as { reasoning_effort: 'low' }),
      });

      const content = completion.choices[0]?.message?.content;
      if (!content) {
        throw new BadRequestException('No content generated');
      }

      return content.trim();
    } catch (error) {
      this.logger.error(`Groq API error: ${error}`);
      if (error instanceof BadRequestException) {
        throw error;
      }
      throw new BadRequestException('Failed to generate content');
    }
  }

  /**
   * Thin public passthrough onto the private raw completion runner, for
   * callers (e.g. AiTextService) that need a raw Groq completion as a
   * fallback rather than one of the typed prompt-building methods below.
   */
  async completeRaw(
    systemPrompt: string,
    userPrompt: string,
    opts?: { temperature?: number; maxTokens?: number; model?: string },
  ): Promise<string> {
    return this.generateCompletion(systemPrompt, userPrompt, opts);
  }

  /**
   * Generate a short, descriptive title for a chat conversation from the
   * user's first message. Cheap + fast (small token budget). Returns a cleaned
   * 3-6 word Title-Case string.
   */
  async generateConversationTitle(firstMessage: string): Promise<string> {
    const system =
      'You generate short, descriptive titles for chat conversations. ' +
      'Reply with ONLY the title: 3 to 6 words, Title Case, no surrounding ' +
      'quotes, no trailing punctuation, no emojis.';
    const user = `First message:\n"""${firstMessage.slice(0, 500)}"""\n\nTitle:`;

    const raw = await this.generateCompletion(system, user, {
      temperature: 0.3,
      // gpt-oss (reasoning model) needs a little headroom even at low effort;
      // a 24-token budget returns empty. 128 is ample for a short title.
      maxTokens: 128,
    });

    return raw
      .replace(/^["'#\s]+/, '')
      .replace(/["'\s]+$/, '')
      .replace(/[.!?]+$/, '')
      .slice(0, 60)
      .trim();
  }

  /**
   * Generate a social media post
   */
  async generatePost(options: GeneratePostOptions): Promise<string> {
    const { topic, platform, tone, additionalContext } = options;

    const userPrompt = USER_PROMPTS.generatePost(
      topic,
      platform,
      tone,
      additionalContext,
    );

    return this.generateCompletion(SYSTEM_PROMPTS.contentGenerator, userPrompt);
  }

  /**
   * Build the system+user prompt pair for generateCaption without running
   * it. Exposed so provider-agnostic callers (e.g. AiTextService via the
   * controller layer) can reuse the exact same prompt through any provider.
   */
  buildCaptionPrompt(options: GenerateCaptionOptions): {
    system: string;
    user: string;
  } {
    const { description, platform, tone, includeHashtags, includeCta, voice } =
      options;

    const user = USER_PROMPTS.generateCaption(
      description,
      platform,
      tone,
      includeHashtags,
      includeCta,
    );

    return {
      system: withBrandVoice(SYSTEM_PROMPTS.captionWriter, voice ?? ''),
      user,
    };
  }

  /**
   * Generate a caption for media content
   */
  async generateCaption(options: GenerateCaptionOptions): Promise<string> {
    const { system, user } = this.buildCaptionPrompt(options);

    return this.generateCompletion(system, user);
  }

  /**
   * Build the system+user prompt pair for generateCaptionVariants without
   * running it. See buildCaptionPrompt for why this exists.
   */
  buildCaptionVariantsPrompt(options: GenerateCaptionVariantsOptions): {
    system: string;
    user: string;
  } {
    const { description, platform, count, tone, voice } = options;

    const user = USER_PROMPTS.generateCaptionVariants(
      description,
      platform,
      count,
      tone,
    );

    return {
      system: withBrandVoice(SYSTEM_PROMPTS.captionWriter, voice ?? ''),
      user,
    };
  }

  /**
   * Generate `count` distinct captions from a single idea/description.
   * Unlike generateVariations (which rewrites an existing post), this starts
   * from a prompt, so it powers the composer's "generate N options" flow.
   */
  async generateCaptionVariants(
    options: GenerateCaptionVariantsOptions,
  ): Promise<string[]> {
    const { system, user } = this.buildCaptionVariantsPrompt(options);

    // ~400 tokens of headroom per requested caption so longer platforms
    // (LinkedIn/Instagram) don't get truncated mid-variant.
    const result = await this.generateCompletion(system, user, {
      maxTokens: Math.min(4096, 512 + options.count * 400),
    });

    return this.parseNumberedList(result, options.count);
  }

  /**
   * Parse a numbered list ("1. ...", "2) ...") into up to `max` trimmed
   * entries. Continuation lines (no leading number) are appended to the
   * current entry so multi-line captions survive. Public so orchestrators
   * that route through AiTextService (Gemini-primary) can reuse the parsing.
   */
  parseNumberedList(raw: string, max: number): string[] {
    const entries: string[] = [];
    let current = '';

    for (const line of raw.split('\n')) {
      const numberMatch = line.match(/^\s*\d+[.)]\s*/);
      if (numberMatch) {
        if (current.trim()) entries.push(current.trim());
        current = line.replace(/^\s*\d+[.)]\s*/, '');
      } else if (line.trim() && current) {
        current += '\n' + line.trim();
      }
    }
    if (current.trim()) entries.push(current.trim());

    // Fallback: model ignored the numbered format entirely — treat the whole
    // response as a single caption rather than returning nothing.
    if (entries.length === 0 && raw.trim()) {
      entries.push(raw.trim());
    }

    return entries.slice(0, max);
  }

  /**
   * Build the system+user prompt pair for generateHashtags without running
   * it. See buildCaptionPrompt for why this exists.
   */
  buildHashtagsPrompt(options: GenerateHashtagsOptions): {
    system: string;
    user: string;
  } {
    const { topic, platform, count } = options;

    const user = USER_PROMPTS.generateHashtags(topic, platform, count);

    return { system: SYSTEM_PROMPTS.hashtagGenerator, user };
  }

  /**
   * Generate hashtags for a topic
   */
  async generateHashtags(options: GenerateHashtagsOptions): Promise<string[]> {
    const { system, user } = this.buildHashtagsPrompt(options);

    const result = await this.generateCompletion(system, user);

    return this.parseHashtags(
      result,
      clampHashtagCount(options.platform, options.count),
    );
  }

  /**
   * Every `#tag` in a reply, in order, each once (case-insensitive), at most
   * `max`. Reads tags anywhere, so "#a #b" on one line counts as two.
   */
  parseHashtags(raw: string, max: number): string[] {
    const seen = new Set<string>();
    const tags: string[] = [];
    for (const [tag] of raw.matchAll(/#[\p{L}\p{N}_]+/gu)) {
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      tags.push(tag);
    }
    return tags.slice(0, Math.max(0, max));
  }

  /**
   * Generate content ideas
   */
  async generateIdeas(options: GenerateIdeasOptions): Promise<ContentIdea[]> {
    const { niche, platform, count, contentType } = options;

    const userPrompt = USER_PROMPTS.generateIdeas(
      niche,
      platform,
      count,
      contentType,
    );

    const result = await this.generateCompletion(
      SYSTEM_PROMPTS.ideaGenerator,
      userPrompt,
      {
        maxTokens: 2048,
      },
    );

    // Parse ideas from the response
    const ideas: ContentIdea[] = [];
    const lines = result.split('\n').filter((line) => line.trim());

    let currentIdea: Partial<ContentIdea> = {};
    for (const line of lines) {
      // Match numbered items like "1.", "2.", etc.
      const numberMatch = line.match(/^\d+\.\s*(.+)/);
      if (numberMatch) {
        if (currentIdea.title) {
          ideas.push(currentIdea as ContentIdea);
        }
        currentIdea = { title: numberMatch[1], description: '', format: '' };
      } else if (currentIdea.title) {
        // Check for format indicators
        if (line.toLowerCase().includes('format:')) {
          currentIdea.format = line.replace(/format:/i, '').trim();
        } else if (!currentIdea.description) {
          currentIdea.description = line.trim();
        }
      }
    }

    // Push the last idea
    if (currentIdea.title) {
      ideas.push(currentIdea as ContentIdea);
    }

    return ideas;
  }

  /**
   * Generate YouTube video metadata
   */
  async generateYouTubeMetadata(
    options: GenerateYouTubeMetadataOptions,
  ): Promise<YouTubeMetadataResult> {
    const { videoDescription, targetAudience } = options;

    const userPrompt = USER_PROMPTS.generateYouTubeMetadata(
      videoDescription,
      targetAudience,
    );

    const result = await this.generateCompletion(
      SYSTEM_PROMPTS.contentGenerator,
      userPrompt,
      {
        maxTokens: 2048,
      },
    );

    // Parse the structured response
    let title = '';
    let description = '';
    let tags: string[] = [];

    const lines = result.split('\n');
    let currentSection = '';

    for (const line of lines) {
      if (line.toUpperCase().startsWith('TITLE:')) {
        currentSection = 'title';
        title = line.replace(/TITLE:/i, '').trim();
      } else if (line.toUpperCase().startsWith('DESCRIPTION:')) {
        currentSection = 'description';
        description = line.replace(/DESCRIPTION:/i, '').trim();
      } else if (line.toUpperCase().startsWith('TAGS:')) {
        currentSection = 'tags';
        const tagsString = line.replace(/TAGS:/i, '').trim();
        tags = tagsString.split(',').map((tag) => tag.trim());
      } else if (currentSection === 'description' && line.trim()) {
        description += '\n' + line;
      }
    }

    return {
      title: title || 'Untitled Video',
      description: description || videoDescription,
      tags: tags.length > 0 ? tags : [],
    };
  }

  /**
   * Repurpose content from one platform to another
   */
  async repurposeContent(options: RepurposeContentOptions): Promise<string> {
    const { system, user } = this.buildRepurposePrompt(options);
    return this.generateCompletion(system, user);
  }

  /** The system+user pair for repurposeContent. See buildCaptionPrompt. */
  buildRepurposePrompt(options: RepurposeContentOptions): {
    system: string;
    user: string;
  } {
    const { originalContent, sourcePlatform, targetPlatform, voice } = options;
    return {
      system: withBrandVoice(SYSTEM_PROMPTS.repurposer, voice ?? ''),
      user: USER_PROMPTS.repurposeContent(
        originalContent,
        sourcePlatform,
        targetPlatform,
      ),
    };
  }

  /**
   * Build the system+user prompt pair for improvePost without running it.
   * See buildCaptionPrompt for why this exists.
   */
  buildImprovePrompt(options: ImprovePostOptions): {
    system: string;
    user: string;
  } {
    const { originalPost, platform, improvementFocus, voice } = options;

    const user = USER_PROMPTS.improvePost(
      originalPost,
      platform,
      improvementFocus,
    );

    return {
      system: withBrandVoice(SYSTEM_PROMPTS.rewriter, voice ?? ''),
      user,
    };
  }

  /**
   * Improve an existing post
   */
  async improvePost(options: ImprovePostOptions): Promise<string> {
    const { system, user } = this.buildImprovePrompt(options);

    return this.generateCompletion(system, user);
  }

  /**
   * Generate a thread (Twitter/Threads)
   */
  async generateThread(options: GenerateThreadOptions): Promise<string[]> {
    const { topic, platform, postCount } = options;

    const userPrompt = USER_PROMPTS.generateThreadIdeas(
      topic,
      platform,
      postCount,
    );

    const result = await this.generateCompletion(
      SYSTEM_PROMPTS.contentGenerator,
      userPrompt,
      {
        maxTokens: 2048,
      },
    );

    // Parse thread posts from the response
    const posts: string[] = [];
    const lines = result.split('\n');
    let currentPost = '';

    for (const line of lines) {
      const numberMatch = line.match(/^\d+[\.\)]\s*/);
      if (numberMatch) {
        if (currentPost) {
          posts.push(currentPost.trim());
        }
        currentPost = line.replace(/^\d+[\.\)]\s*/, '');
      } else if (line.trim() && currentPost) {
        currentPost += ' ' + line.trim();
      }
    }

    if (currentPost) {
      posts.push(currentPost.trim());
    }

    return posts;
  }

  /**
   * Generate a social media bio
   */
  async generateBio(options: GenerateBioOptions): Promise<string> {
    const { description, platform, keywords } = options;

    const userPrompt = USER_PROMPTS.generateBio(
      description,
      platform,
      keywords,
    );

    return this.generateCompletion(
      SYSTEM_PROMPTS.contentGenerator,
      userPrompt,
      {
        maxTokens: 256,
      },
    );
  }

  /**
   * Translate content to another language
   */
  async translateContent(options: TranslateContentOptions): Promise<string> {
    const { system, user } = this.buildTranslatePrompt(options);
    return this.generateCompletion(system, user);
  }

  /** The system+user pair for translateContent. See buildCaptionPrompt. */
  buildTranslatePrompt(options: TranslateContentOptions): {
    system: string;
    user: string;
  } {
    const { content, targetLanguage, platform, keep } = options;
    return {
      system: SYSTEM_PROMPTS.translator,
      user: USER_PROMPTS.translateContent(
        content,
        targetLanguage,
        platform,
        keep,
      ),
    };
  }

  /**
   * Build the system+user prompt pair for generateVariations without
   * running it. See buildCaptionPrompt for why this exists.
   */
  buildVariationsPrompt(
    content: string,
    platform: Platform,
    count: number = 3,
  ): { system: string; user: string } {
    const user = `Create ${count} different variations of this ${platform} post. Each should convey the same message but with different wording, structure, or approach.

Original post:
${content}

Provide ${count} variations, numbered 1 through ${count}. Each should be complete and ready to publish.`;

    return { system: SYSTEM_PROMPTS.contentGenerator, user };
  }

  /**
   * Generate multiple variations of a post
   */
  async generateVariations(
    content: string,
    platform: Platform,
    count: number = 3,
  ): Promise<string[]> {
    const { system, user } = this.buildVariationsPrompt(
      content,
      platform,
      count,
    );

    const result = await this.generateCompletion(system, user, {
      maxTokens: 2048,
    });

    // Parse variations
    const variations: string[] = [];
    const lines = result.split('\n');
    let currentVariation = '';

    for (const line of lines) {
      const numberMatch = line.match(/^\d+[\.\)]\s*/);
      if (numberMatch) {
        if (currentVariation) {
          variations.push(currentVariation.trim());
        }
        currentVariation = line.replace(/^\d+[\.\)]\s*/, '');
      } else if (line.trim() && currentVariation) {
        currentVariation += ' ' + line.trim();
      }
    }

    if (currentVariation) {
      variations.push(currentVariation.trim());
    }

    return variations.slice(0, count);
  }

  /**
   * Cheap staleness check for evergreen recycled content: asks whether the
   * caption is time-bound (mentions a specific past year, a since-passed
   * event/promo, "this weekend", etc.) and therefore unsuitable to keep
   * recycling as-is. Small token budget, low temperature (deterministic-ish
   * judgment call, not creative writing). Parses defensively — any
   * unexpected/non-JSON response is treated as "not stale" rather than
   * thrown, so a flaky model response never wrongly flags a post (the
   * caller additionally wraps this in try/catch for the same reason).
   */
  async checkFreshness(
    caption: string,
  ): Promise<{ isStale: boolean; reason: string | null }> {
    const system =
      'You check social media post captions for staleness. A caption is ' +
      'stale if it mentions a specific past year/date, an expired ' +
      'promotion or discount code, a one-time event that has already ' +
      'passed, or other time-bound wording that would read as outdated if ' +
      'republished today. Reply with ONLY a single-line JSON object: ' +
      '{"isStale": boolean, "reason": string|null}. "reason" is a short ' +
      'phrase (e.g. "mentions 2025") when isStale is true, otherwise null. ' +
      'No markdown, no code fences, no extra text.';
    const user = `Caption:\n"""${caption.slice(0, 500)}"""`;

    const raw = await this.generateCompletion(system, user, {
      temperature: 0.2,
      // gpt-oss (reasoning model) headroom — 100 can come back empty.
      maxTokens: 128,
    });

    try {
      const cleaned = raw
        .trim()
        .replace(/^```(?:json)?/i, '')
        .replace(/```$/, '')
        .trim();
      const parsed = JSON.parse(cleaned) as {
        isStale?: unknown;
        reason?: unknown;
      };
      const isStale = parsed.isStale === true;
      const reason =
        isStale && typeof parsed.reason === 'string' ? parsed.reason : null;
      return { isStale, reason };
    } catch (error) {
      this.logger.warn(
        `checkFreshness: failed to parse Groq response: ${error}`,
      );
      return { isStale: false, reason: null };
    }
  }

  /**
   * Analyze a post for improvements
   */
  async analyzePost(
    content: string,
    platform: Platform,
  ): Promise<{
    score: number;
    strengths: string[];
    improvements: string[];
    suggestions: string;
  }> {
    const prompt = `Analyze this ${platform} post and provide feedback:

Post:
${content}

Provide your analysis in this exact format:
SCORE: [1-10]
STRENGTHS:
- [strength 1]
- [strength 2]
IMPROVEMENTS:
- [improvement 1]
- [improvement 2]
SUGGESTIONS: [A brief paragraph with specific suggestions to improve the post]`;

    const result = await this.generateCompletion(
      SYSTEM_PROMPTS.contentGenerator,
      prompt,
      {
        temperature: 0.5,
      },
    );

    // Parse the analysis
    let score = 7;
    const strengths: string[] = [];
    const improvements: string[] = [];
    let suggestions = '';
    let currentSection = '';

    const lines = result.split('\n');
    for (const line of lines) {
      if (line.toUpperCase().startsWith('SCORE:')) {
        const scoreMatch = line.match(/\d+/);
        if (scoreMatch) {
          score = Math.min(10, Math.max(1, parseInt(scoreMatch[0])));
        }
      } else if (line.toUpperCase().startsWith('STRENGTHS:')) {
        currentSection = 'strengths';
      } else if (line.toUpperCase().startsWith('IMPROVEMENTS:')) {
        currentSection = 'improvements';
      } else if (line.toUpperCase().startsWith('SUGGESTIONS:')) {
        currentSection = 'suggestions';
        suggestions = line.replace(/SUGGESTIONS:/i, '').trim();
      } else if (line.trim().startsWith('-')) {
        const item = line.replace(/^-\s*/, '').trim();
        if (currentSection === 'strengths') {
          strengths.push(item);
        } else if (currentSection === 'improvements') {
          improvements.push(item);
        }
      } else if (currentSection === 'suggestions' && line.trim()) {
        suggestions += ' ' + line.trim();
      }
    }

    return { score, strengths, improvements, suggestions: suggestions.trim() };
  }
}
