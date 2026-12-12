import {
  BadGatewayException,
  Inject,
  Injectable,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DRIZZLE } from '../drizzle/drizzle.module';
import type { DbType } from '../drizzle/db';
import { workspace } from '../drizzle/schema/workspace.schema';
import { workspaceBrandProfiles } from '../drizzle/schema/workspace-brand-profile.schema';
import {
  extractPageMeta,
  fetchPublicHtml,
} from '../media-library/lib/link-meta';
import { AiTextService } from './ai-text.service';
import {
  CAPTION_WRITER_EFFORT,
  CAPTION_WRITER_FALLBACKS,
  CAPTION_WRITER_MODEL,
  CLAUDE_FAST_MODEL,
  ClaudeTextService,
  type GenerateOptions,
} from './claude-text.service';
import {
  AiTokenService,
  perChannelCost,
  TokenDeductResult,
} from './services/ai-token.service';
import {
  ensureLink,
  factLines,
  fillBlanksPrompt,
  finishPrompt,
  fitPrompt,
  groundedValues,
  joinContinuation,
  linkPrompt,
  type BlankFacts,
  type ComposerPlatform,
} from './lib/composer-assist';
import { liveWorkspaces } from '../posts/soft-delete/soft-delete';
import {
  BrandVoiceService,
  type BrandVoicePromptSource,
} from '../brand-voice/brand-voice.service';
import { brandVoicePrompt } from '../brand-voice/lib/brand-voice-prompt';
import type { HashtagsMode } from '../brand-voice/brand-voice.types';
import { toPlainText } from './lib/plain-text';
import {
  countLength,
  effectiveCap,
  isAiPlatform,
} from './skills/platform-limits';
import {
  checkChannel,
  isEmptyBody,
  mergeIssues,
  restoreHashtags,
  trimToFit,
  type WriteIssue,
} from './skills/post-check';
import {
  captionPrompt,
  parseCaptionReply,
  repairPrompt,
  restoreEscapes,
  TITLE_DESCRIPTION_SCHEMA,
} from './skills/caption-prompt';
import {
  improveInstruction,
  shouldImprove,
  type CaptionBrief,
} from './skills/improver';
import type {
  AccountKind,
  AiPlatform,
  CaptionSurface,
} from './skills/skill-types';

export interface FitChannel {
  platform: ComposerPlatform;
  maxChars: number;
}

export interface FitVariation {
  platform: ComposerPlatform;
  text: string;
  /**
   * Still past the channel's limit. Kept for older clients: the post-check
   * now repairs and trims, so this is false unless the platform has no skill.
   */
  isOverLimit: boolean;
  /** What the post-check changed, as the write route reports it. */
  issues: WriteIssue[];
}

export interface WriteChannel {
  key: string;
  platform: AiPlatform;
  surface?: CaptionSurface;
  accountKind?: AccountKind;
  maxChars?: number;
}

export interface WriteVariation {
  key: string;
  platform: AiPlatform;
  status: 'ok' | 'failed';
  /** The body: caption, post or description. Plain text. */
  text?: string;
  /** YouTube and Pinterest only. */
  title?: string;
  issues: WriteIssue[];
}

/** What a model call cost, summed into `ai_usage_log`. */
interface ApiTokens {
  inputTokens: number;
  outputTokens: number;
}

/** The code on a write where no channel came back. */
export const AI_WRITE_FAILED_CODE = 'AI_WRITE_FAILED';

/** Room for a 5,000-character description plus low-effort thinking. */
const WRITER_MAX_TOKENS = 8192;
const REPAIR_MAX_TOKENS = 4096;
/**
 * A writer call's deadline per attempt, with one retry (a 429 or 529 is
 * worth one): a stuck channel becomes `failed`, uncharged, in about 80s
 * rather than the SDK's 10 minutes x 3.
 */
export const WRITER_TIMEOUT_MS = 40_000;
const WRITER_MAX_RETRIES = 1;
/** The repair is a nicety: one short attempt, then the trim. */
const REPAIR_TIMEOUT_MS = 20_000;
/** The Gemini/Groq fallback's reply cap, as the composer always used. */
const FALLBACK_MAX_TOKENS = 2048;

const URL_PATTERN = /https?:\/\/[^\s<>]+/g;

/** Sent to the page we read: says who is asking, like the link library does. */
const LINK_USER_AGENT =
  'Mozilla/5.0 (compatible; SocialMediaBot/1.0; +https://example.com)';

/**
 * The composer's own Maestro actions that no older endpoint covered.
 *
 * Claude through the Messages API when ANTHROPIC_API_KEY is set (Haiku for
 * the single actions, the prompt improver and repairs; CAPTION_WRITER_MODEL
 * for the multi-channel write); the shared AiTextService (Gemini, then Groq)
 * otherwise, so a deployment without the key keeps working. Each action is
 * ONE metered unit through AiTokenService.executeWithTokens: nothing is
 * charged when the model call fails, or when the request is refused before
 * it (an unreadable link).
 *
 * Every text that comes back passes through `toPlainText` and, for the
 * multi-channel routes, the deterministic post-check (skills/post-check.ts).
 */
@Injectable()
export class ComposerAssistService {
  private readonly logger = new Logger(ComposerAssistService.name);

  constructor(
    private readonly claude: ClaudeTextService,
    private readonly aiText: AiTextService,
    private readonly aiTokens: AiTokenService,
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly brandVoice: BrandVoiceService,
  ) {}

  async finishDraft(
    workspaceId: string,
    userId: string,
    input: { caption: string; platform?: ComposerPlatform; maxChars?: number },
  ): Promise<{ content: string; usage: TokenDeductResult }> {
    // Read before metering: a voice read is never charged, and never fails.
    const source = await this.brandVoice.loadPromptSource(workspaceId);
    const { system, user } = finishPrompt({
      ...input,
      ...voiceFor(source, input.platform),
    });
    const { result, usage } = await this.aiTokens.executeWithTokens(
      workspaceId,
      userId,
      'finish_draft',
      input.platform,
      `Finish draft: ${input.caption.substring(0, 80)}`,
      async () => {
        const reply = await this.model(system, user);
        // Only the continuation is cleaned: the draft stays byte for byte.
        const continuation = toPlainText(
          restoreEscapes(reply.text, input.caption),
        );
        const content = joinContinuation(input.caption, continuation);
        return {
          result: content,
          outputLength: content.length,
          apiInputTokens: reply.inputTokens,
          apiOutputTokens: reply.outputTokens,
        };
      },
    );
    return { content: result, usage };
  }

  /**
   * One caption adapted per channel, each through that platform's skill and
   * the post-check (repair, then trim). All or nothing, as before: a channel
   * that comes back empty fails the run and nothing is charged. Priced base +
   * per channel.
   */
  async fitChannels(
    workspaceId: string,
    userId: string,
    input: { caption: string; channels: FitChannel[] },
  ): Promise<{ variations: FitVariation[]; usage: TokenDeductResult }> {
    const source = await this.brandVoice.loadPromptSource(workspaceId);
    const cost = perChannelCost('fit_channels', input.channels.length);
    const { result, usage } = await this.aiTokens.executeWithTokens(
      workspaceId,
      userId,
      'fit_channels',
      // The log column is 30 characters; a list of platforms overflows it.
      undefined,
      `Fit ${input.channels.length} channel(s): ${input.caption.substring(0, 60)}`,
      async () => {
        // Set when one channel fails: the run is lost, so the others stop
        // before their (uncharged, but paid-for) repair calls.
        const run = { failed: false };
        const lose = (): never => {
          run.failed = true;
          throw emptyChannel();
        };
        const fitOne = async ({ platform, maxChars }: FitChannel) => {
          const { system, user } = fitPrompt({
            caption: input.caption,
            platform,
            maxChars,
            ...voiceFor(source, platform),
          });
          const reply = await this.model(system, user);
          if (run.failed) throw emptyChannel();
          const raw = restoreEscapes(reply.text, input.caption).trim();
          if (!raw) lose();
          const cap = isAiPlatform(platform)
            ? effectiveCap(platform, undefined, maxChars)
            : maxChars;
          const fitted = await this.enforce(
            {
              platform,
              cap,
              // The caption's own hashtags survive the rewrite.
              text: restoreHashtags(input.caption, raw),
            },
            run,
          );
          if (isEmptyBody(fitted.text)) lose();
          const variation: FitVariation = {
            platform,
            text: fitted.text,
            isOverLimit: countLength(platform, fitted.text) > maxChars,
            issues: fitted.issues,
          };
          return { variation, tokens: sumTokens([reply, fitted]) };
        };
        const results = await Promise.all(
          input.channels.map((channel) =>
            fitOne(channel).catch((err: unknown) => {
              // Any failure (an error, not just an empty reply) loses the run.
              run.failed = true;
              throw err;
            }),
          ),
        );
        const tokens = sumTokens(results.map((r) => r.tokens));
        const variations = results.map((r) => r.variation);
        return {
          result: variations,
          outputLength: variations.reduce((n, v) => n + v.text.length, 0),
          tokensUsed: cost,
          apiInputTokens: tokens.inputTokens,
          apiOutputTokens: tokens.outputTokens,
        };
      },
      { tokensRequired: cost },
    );
    return { variations: result, usage };
  }

  /**
   * Writes the instruction fresh for each channel: N parallel calls, each
   * with that platform's skill, the brand voice for that platform, the raw
   * instruction and (when the improver ran) one shared brief.
   *
   * Partial success is a success: failed channels come back `failed` and are
   * not charged. When none came back the run throws 502 AI_WRITE_FAILED
   * inside the meter, so nothing is charged. Priced base + per successful
   * channel; the check before asks for every channel.
   */
  async writeChannels(
    workspaceId: string,
    userId: string,
    input: {
      instruction: string;
      draft?: string;
      channels: WriteChannel[];
      improve?: 'auto' | 'off';
    },
  ): Promise<{ variations: WriteVariation[]; usage: TokenDeductResult }> {
    // Read before metering: a voice read is never charged, and never fails.
    const source = await this.brandVoice.loadPromptSource(workspaceId);
    const count = input.channels.length;
    const { result, usage } = await this.aiTokens.executeWithTokens(
      workspaceId,
      userId,
      'write_channels',
      // The log column is 30 characters; a list of platforms overflows it.
      undefined,
      `Write ${count} channel(s): ${input.instruction.substring(0, 60)}`,
      async () => {
        const improved =
          this.claude.isReady() &&
          shouldImprove({
            instruction: input.instruction,
            channelCount: count,
            improve: input.improve,
          })
            ? await improveInstruction(
                (system, user, o) =>
                  this.claude.generate(system, user, {
                    model: CLAUDE_FAST_MODEL,
                    effort: 'low',
                    maxTokens: o.maxTokens,
                    timeoutMs: o.timeoutMs,
                    jsonSchema: o.jsonSchema,
                  }),
                { instruction: input.instruction, draft: input.draft },
              )
            : { brief: null, inputTokens: 0, outputTokens: 0 };

        const results = await Promise.all(
          input.channels.map((channel) =>
            this.writeOne(channel, input, improved.brief, source).catch(
              (err: unknown) => {
                this.logger.warn(
                  `Write failed for ${channel.platform}: ${err instanceof Error ? err.message : String(err)}`,
                );
                return {
                  variation: failedVariation(channel),
                  tokens: { inputTokens: 0, outputTokens: 0 },
                };
              },
            ),
          ),
        );
        const variations = results.map((r) => r.variation);
        const succeeded = variations.filter((v) => v.status === 'ok').length;
        if (succeeded === 0) {
          throw new BadGatewayException({
            statusCode: 502,
            error: 'Bad Gateway',
            code: AI_WRITE_FAILED_CODE,
            message:
              'Maestro could not write for any of these channels. Please try again.',
          });
        }
        const tokens = sumTokens([improved, ...results.map((r) => r.tokens)]);
        return {
          result: variations,
          outputLength: variations.reduce(
            (n, v) => n + (v.text?.length ?? 0) + (v.title?.length ?? 0),
            0,
          ),
          tokensUsed: perChannelCost('write_channels', succeeded),
          apiInputTokens: tokens.inputTokens,
          apiOutputTokens: tokens.outputTokens,
        };
      },
      { tokensRequired: perChannelCost('write_channels', count) },
    );
    return { variations: result, usage };
  }

  private async writeOne(
    channel: WriteChannel,
    input: { instruction: string; draft?: string },
    brief: CaptionBrief | null,
    source: BrandVoicePromptSource,
  ): Promise<{ variation: WriteVariation; tokens: ApiTokens }> {
    const { platform, surface, accountKind, maxChars } = channel;
    const cap = effectiveCap(platform, surface, maxChars);
    const { system, user, fields } = captionPrompt({
      platform,
      surface,
      accountKind,
      maxChars: cap,
      instruction: input.instruction,
      draft: input.draft,
      brief,
      ...voiceFor(source, platform),
    });
    const reply = await this.model(system, user, {
      model: CAPTION_WRITER_MODEL,
      effort: CAPTION_WRITER_EFFORT,
      maxTokens: WRITER_MAX_TOKENS,
      timeoutMs: WRITER_TIMEOUT_MS,
      maxRetries: WRITER_MAX_RETRIES,
      fallbackModels: CAPTION_WRITER_FALLBACKS,
      jsonSchema:
        fields === 'title+description' ? TITLE_DESCRIPTION_SCHEMA : undefined,
    });
    const sources = `${input.instruction}\n${input.draft ?? ''}`;
    const parsed = parseCaptionReply(
      restoreEscapes(reply.text, sources),
      fields,
    );
    // A title-and-description reply that cannot be read has failed: its
    // braces must never become the description.
    if (!parsed) {
      return {
        variation: failedVariation(channel),
        tokens: sumTokens([reply]),
      };
    }
    const fitted = await this.enforce({
      platform,
      surface,
      cap,
      text: parsed.text,
      title: parsed.title,
    });
    const tokens = sumTokens([reply, fitted]);
    // Nothing left, or only the tag block: failed, and so not charged.
    if (isEmptyBody(fitted.text)) {
      return { variation: failedVariation(channel), tokens };
    }
    return {
      variation: {
        key: channel.key,
        platform,
        status: 'ok',
        text: fitted.text,
        ...(fitted.title ? { title: fitted.title } : {}),
        issues: fitted.issues,
      },
      tokens,
    };
  }

  /**
   * The post-check, then — for a channel still over its cap — one uncharged
   * shortening call on the fast model, then a trim at a sentence boundary.
   * A repair that loses a URL the text had is not used.
   */
  private async enforce(
    input: {
      platform: string;
      surface?: CaptionSurface;
      cap: number;
      text: string;
      title?: string;
    },
    /** A run already lost starts no repair. */
    run: { failed: boolean } = { failed: false },
  ): Promise<{
    text: string;
    title?: string;
    issues: WriteIssue[];
    inputTokens: number;
    outputTokens: number;
  }> {
    const { platform, surface, cap } = input;
    const first = checkChannel(input);
    let { text, issues } = first;
    let tokens: ApiTokens = { inputTokens: 0, outputTokens: 0 };

    if (first.isOverCap && isAiPlatform(platform) && !run.failed) {
      try {
        const prompt = repairPrompt({ platform, cap, text });
        const reply = await this.model(prompt.system, prompt.user, {
          model: CLAUDE_FAST_MODEL,
          effort: 'low',
          maxTokens: REPAIR_MAX_TOKENS,
          timeoutMs: REPAIR_TIMEOUT_MS,
          maxRetries: 0,
        });
        tokens = {
          inputTokens: reply.inputTokens,
          outputTokens: reply.outputTokens,
        };
        const repaired = restoreEscapes(reply.text, text).trim();
        if (repaired && keepsEveryUrl(text, repaired)) {
          const again = checkChannel({
            platform,
            surface,
            cap,
            text: repaired,
          });
          text = again.text;
          issues = mergeIssues(issues, again.issues);
        }
      } catch (err) {
        this.logger.warn(
          `Repair failed for ${platform}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }

    if (countLength(platform, text) > cap) {
      text = trimToFit(platform, text, cap);
      issues = mergeIssues(issues, [{ code: 'trimmed', limit: cap }]);
    }
    return { text, title: first.title, issues, ...tokens };
  }

  async postFromLink(
    workspaceId: string,
    userId: string,
    input: { url: string; platform?: ComposerPlatform; maxChars?: number },
  ): Promise<{
    content: string;
    page: { url: string; title?: string; description?: string };
    usage: TokenDeductResult;
  }> {
    // Read before metering: a page we cannot read costs nothing.
    const page = await this.readPage(input.url);
    if (!page.title && !page.description) {
      throw new UnprocessableEntityException(
        'That page has no title or description to write from.',
      );
    }
    const source = await this.brandVoice.loadPromptSource(workspaceId);
    const { system, user } = linkPrompt({
      ...input,
      ...page,
      ...voiceFor(source, input.platform),
    });
    const { result, usage } = await this.aiTokens.executeWithTokens(
      workspaceId,
      userId,
      'link_to_post',
      input.platform,
      `Post from link: ${input.url.substring(0, 80)}`,
      async () => {
        const reply = await this.model(system, user);
        const pageText = `${page.title ?? ''} ${page.description ?? ''} ${input.url}`;
        const content = ensureLink(
          toPlainText(restoreEscapes(reply.text, pageText)),
          input.url,
        );
        return {
          result: content,
          outputLength: content.length,
          apiInputTokens: reply.inputTokens,
          apiOutputTokens: reply.outputTokens,
        };
      },
    );
    return {
      content: result,
      page: {
        url: input.url,
        title: page.title,
        description: page.description,
      },
      usage,
    };
  }

  async fillBlanks(
    workspaceId: string,
    userId: string,
    input: { caption: string; blanks: string[] },
  ): Promise<{
    values: Record<string, string>;
    left: string[];
    usage: TokenDeductResult;
  }> {
    const blanks = [...new Set(input.blanks)];
    // The description is one more thing the workspace states about itself, so
    // it grounds a value; no style block goes in (a value is kept only when it
    // is copied word for word from the sources).
    const [stated, source] = await Promise.all([
      this.loadFacts(workspaceId),
      this.brandVoice.loadPromptSource(workspaceId),
    ]);
    const facts = factLines({
      ...stated,
      brandDescription: source.voice.description,
    });
    const { system, user } = fillBlanksPrompt({
      caption: input.caption,
      blanks,
      facts,
    });
    const { result, usage } = await this.aiTokens.executeWithTokens(
      workspaceId,
      userId,
      'fill_blanks',
      undefined,
      `Fill ${blanks.length} blank(s)`,
      async () => {
        const reply = await this.model(system, user);
        const filled = groundedValues({
          reply: reply.text,
          blanks,
          sources: [input.caption, ...facts],
        });
        return {
          result: filled,
          outputLength: Object.values(filled.values).join('').length,
          apiInputTokens: reply.inputTokens,
          apiOutputTokens: reply.outputTokens,
        };
      },
    );
    return { ...result, usage };
  }

  /**
   * Claude when the key is set; the shared text service (Gemini, then Groq)
   * otherwise, which reports no API tokens.
   */
  private async model(
    system: string,
    user: string,
    opts: GenerateOptions = {},
  ): Promise<{ text: string } & ApiTokens> {
    if (this.claude.isReady()) return this.claude.generate(system, user, opts);
    const text = await this.aiText.complete(system, user, {
      maxTokens: opts.model ? FALLBACK_MAX_TOKENS : 1024,
    });
    return { text, inputTokens: 0, outputTokens: 0 };
  }

  private async readPage(url: string): Promise<{
    title?: string;
    description?: string;
    siteName?: string;
  }> {
    let page: { html: string; finalUrl: string } | null = null;
    try {
      page = await fetchPublicHtml(url, { 'User-Agent': LINK_USER_AGENT });
    } catch (err) {
      this.logger.warn(
        `Link read failed: ${err instanceof Error ? err.message : err}`,
      );
    }
    if (!page) {
      throw new UnprocessableEntityException(
        'That page could not be read. Check the link and try again.',
      );
    }
    const meta = extractPageMeta(page.html, page.finalUrl);
    return {
      title: meta.title?.trim() || undefined,
      description: meta.description?.trim() || undefined,
      siteName: meta.siteName?.trim() || undefined,
    };
  }

  /**
   * What the workspace already states about itself. A failed read is no
   * facts, not a 500: the blanks are then left, which is the safe answer.
   */
  private async loadFacts(workspaceId: string): Promise<BlankFacts> {
    try {
      const [ws] = await this.db
        .select({ name: workspace.name, description: workspace.description })
        .from(workspace)
        .where(and(eq(workspace.id, workspaceId), liveWorkspaces()))
        .limit(1);
      const [brand] = await this.db
        .select({
          sells: workspaceBrandProfiles.sells,
          audience: workspaceBrandProfiles.audience,
          voice: workspaceBrandProfiles.voice,
        })
        .from(workspaceBrandProfiles)
        .where(eq(workspaceBrandProfiles.workspaceId, workspaceId))
        .limit(1);
      return {
        workspaceName: ws?.name,
        workspaceDescription: ws?.description,
        sells: brand?.sells,
        audience: brand?.audience,
        voice: brand?.voice ?? [],
      };
    } catch (err) {
      this.logger.warn(
        `Workspace facts unavailable: ${err instanceof Error ? err.message : err}`,
      );
      return {};
    }
  }
}

/** The brand-voice block for one platform, and its hashtag choice. */
function voiceFor(
  source: BrandVoicePromptSource,
  platform: string | undefined,
): { voice: string; voiceHashtags: HashtagsMode | null } {
  const voice = brandVoicePrompt({ ...source, platform });
  // The voice's hashtag choice only counts when the voice is in the prompt.
  return { voice, voiceHashtags: voice ? source.voice.hashtagsMode : null };
}

function emptyChannel(): BadGatewayException {
  return new BadGatewayException(
    'Maestro returned nothing for one channel. Please try again.',
  );
}

function failedVariation(channel: WriteChannel): WriteVariation {
  return {
    key: channel.key,
    platform: channel.platform,
    status: 'failed',
    issues: [],
  };
}

function sumTokens(parts: ApiTokens[]): ApiTokens {
  return parts.reduce(
    (sum, p) => ({
      inputTokens: sum.inputTokens + p.inputTokens,
      outputTokens: sum.outputTokens + p.outputTokens,
    }),
    { inputTokens: 0, outputTokens: 0 },
  );
}

/** Every URL `before` had is still in `after`. */
function keepsEveryUrl(before: string, after: string): boolean {
  return (before.match(URL_PATTERN) ?? []).every((url) => after.includes(url));
}
