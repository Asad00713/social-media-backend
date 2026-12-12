import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  HttpCode,
  HttpStatus,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  ParseUUIDPipe,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { GroqService } from './groq.service';
import {
  AiTokenService,
  AI_OPERATION_COSTS,
  type TokenDeductResult,
} from './services/ai-token.service';
import {
  ElevenLabsSttService,
  type TranscribedWord,
} from './services/elevenlabs-stt.service';
import { ComposerAiService, REWRITE_MODEL } from './composer-ai.service';
import { ClaudeTextService } from './claude-text.service';
import { toPlainText } from './lib/plain-text';
import { clampHashtagCount } from './prompts';
import { InboxAiService, assertSuggestReplyInput } from './inbox-ai.service';
import {
  GeneratePostDto,
  GenerateCaptionDto,
  GenerateHashtagsDto,
  GenerateIdeasDto,
  GenerateYouTubeMetadataDto,
  RepurposeContentDto,
  ImprovePostDto,
  GenerateThreadDto,
  GenerateBioDto,
  TranslateContentDto,
  GenerateVariationsDto,
  GenerateCaptionVariantsDto,
  AnalyzePostDto,
  GeneratePerChannelDto,
  SuggestReplyDto,
  QuickRepliesDto,
  PLATFORMS,
  TONES,
} from './dto/ai.dto';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { RequireCapability } from '../workspace-members/require-capability.decorator';
import { PlanFeatureGuard } from '../billing/plan/plan-feature.guard';
import { RequiresFeature } from '../billing/plan/requires-feature.decorator';
import { BrandVoiceService } from '../brand-voice/brand-voice.service';
import {
  brandVoicePrompt,
  hashtagsWanted,
  usableBrandName,
} from '../brand-voice/lib/brand-voice-prompt';

/** What `POST /ai/workspaces/:workspaceId/transcribe` replies with. */
export interface TranscribeResponse {
  text: string;
  language?: string;
  durationSeconds?: number;
  /**
   * The spoken words with their start and end in seconds — what captions are
   * cut from. Always present; empty when the speech service timed none.
   */
  words: TranscribedWord[];
  usage: TokenDeductResult;
}

@Controller('ai')
// PlanFeatureGuard does nothing on a route without @RequiresFeature (no plan
// lookup either), so it costs the other AI routes nothing. It runs after the
// membership guard, so a stranger hears "not your workspace", never "upgrade".
@UseGuards(JwtAuthGuard, WorkspaceRoleGuard, PlanFeatureGuard)
export class AiController {
  constructor(
    private readonly groqService: GroqService,
    private readonly aiTokenService: AiTokenService,
    private readonly sttService: ElevenLabsSttService,
    private readonly composerAiService: ComposerAiService,
    private readonly inboxAiService: InboxAiService,
    private readonly brandVoice: BrandVoiceService,
    private readonly claude: ClaudeTextService,
  ) {}

  /**
   * The writing routes' one model call: Claude when ANTHROPIC_API_KEY is set,
   * Groq only when it is not. A Claude failure is not retried on Groq: it
   * fails the call, which is then not charged. The reply is always plain
   * text: networks publish Markdown literally.
   */
  private async write(system: string, user: string): Promise<string> {
    const raw = this.claude.isReady()
      ? await this.claude.complete(system, user, { model: REWRITE_MODEL })
      : await this.groqService.completeRaw(system, user);
    return toPlainText(raw).trim();
  }

  // ==========================================================================
  // Public endpoints (no workspace required)
  // ==========================================================================

  /**
   * Check if AI service is configured and ready
   */
  @Get('status')
  @HttpCode(HttpStatus.OK)
  getStatus() {
    const onClaude = this.claude.isReady();
    const configured = onClaude || this.groqService.isReady();
    return {
      configured,
      sttConfigured: this.sttService.isReady(),
      message: configured
        ? 'AI service is configured and ready'
        : 'AI service is not configured - check ANTHROPIC_API_KEY or GROQ_API_KEY',
      model: onClaude ? REWRITE_MODEL : 'openai/gpt-oss-120b',
      sttProvider: 'ElevenLabs Scribe',
    };
  }

  /**
   * Get available platforms, tones, and token costs
   */
  @Get('options')
  @HttpCode(HttpStatus.OK)
  getOptions() {
    return {
      platforms: PLATFORMS,
      tones: TONES,
      tokenCosts: AI_OPERATION_COSTS,
    };
  }

  /**
   * Get AI usage for a workspace
   */
  @Get('workspaces/:workspaceId/usage')
  @RequireCapability('analytics:view')
  @HttpCode(HttpStatus.OK)
  async getWorkspaceUsage(@Param('workspaceId') workspaceId: string) {
    const usage = await this.aiTokenService.getWorkspaceAiUsage(workspaceId);
    const recentLogs = await this.aiTokenService.getRecentUsageLogs(
      workspaceId,
      10,
    );

    return {
      tokens: usage,
      recentActivity: recentLogs.map((log) => ({
        operation: log.operation,
        tokensUsed: log.tokensUsed,
        platform: log.platform,
        user: log.user,
        createdAt: log.createdAt,
        success: log.success,
      })),
    };
  }

  // ==========================================================================
  // AI Generation endpoints (require workspace + tokens)
  // ==========================================================================

  /**
   * Generate a social media post
   */
  @Post('workspaces/:workspaceId/generate/post')
  @RequireCapability('posts:draft')
  @HttpCode(HttpStatus.OK)
  async generatePost(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() dto: GeneratePostDto,
  ) {
    const { result, usage } = await this.aiTokenService.executeWithTokens(
      workspaceId,
      user.userId,
      'generate_post',
      dto.platform,
      `Post about: ${dto.topic.substring(0, 100)}`,
      async () => {
        const content = await this.groqService.generatePost({
          topic: dto.topic,
          platform: dto.platform,
          tone: dto.tone,
          additionalContext: dto.additionalContext,
        });
        return { result: content, outputLength: content.length };
      },
    );

    return { content: result, usage };
  }

  /**
   * Generate a caption for media content
   */
  @Post('workspaces/:workspaceId/generate/caption')
  @RequireCapability('posts:draft')
  @HttpCode(HttpStatus.OK)
  async generateCaption(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() dto: GenerateCaptionDto,
  ) {
    // Read before metering: a voice read is never charged, and never fails.
    const source = await this.brandVoice.loadPromptSource(workspaceId);
    const voice = brandVoicePrompt({ ...source, platform: dto.platform });
    const { result, usage } = await this.aiTokenService.executeWithTokens(
      workspaceId,
      user.userId,
      'generate_caption',
      dto.platform,
      `Caption for: ${dto.description.substring(0, 100)}`,
      async () => {
        const { system, user: prompt } = this.groqService.buildCaptionPrompt({
          description: dto.description,
          platform: dto.platform,
          tone: dto.tone,
          // The request wins; otherwise the voice decides, so "Do not
          // include hashtags" cannot override a voice that asks for them.
          includeHashtags: dto.includeHashtags ?? hashtagsWanted(source.voice),
          includeCta: dto.includeCta,
          voice,
        });
        const content = await this.write(system, prompt);
        return { result: content, outputLength: content.length };
      },
    );

    return { content: result, usage };
  }

  /**
   * Generate hashtags for a topic
   */
  @Post('workspaces/:workspaceId/generate/hashtags')
  @RequireCapability('posts:draft')
  @HttpCode(HttpStatus.OK)
  async generateHashtags(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() dto: GenerateHashtagsDto,
  ) {
    // The platform's cap wins over the request (QA: 8 asked, Instagram shows 5).
    const count = clampHashtagCount(dto.platform, dto.count);
    if (count === 0) {
      // Pinterest takes none: no model call, nothing charged.
      return { hashtags: [], usage: await this.unchargedUsage(workspaceId) };
    }
    const { result, usage } = await this.aiTokenService.executeWithTokens(
      workspaceId,
      user.userId,
      'generate_hashtags',
      dto.platform,
      `Hashtags for: ${dto.topic.substring(0, 100)}`,
      async () => {
        const { system, user: prompt } = this.groqService.buildHashtagsPrompt({
          topic: dto.topic,
          platform: dto.platform,
          count,
        });
        const hashtags = this.groqService.parseHashtags(
          await this.write(system, prompt),
          count,
        );
        return { result: hashtags, outputLength: hashtags.join(' ').length };
      },
    );

    return { hashtags: result, usage };
  }

  /** The usage block of a call that charged nothing, in the metered shape. */
  private async unchargedUsage(
    workspaceId: string,
  ): Promise<TokenDeductResult> {
    const now = await this.aiTokenService.getWorkspaceAiUsage(workspaceId);
    return {
      success: true,
      tokensDeducted: 0,
      tokensRemaining: now.remaining,
      monthlyLimit: now.limit,
      resetsAt: now.resetsAt ?? null,
    };
  }

  /**
   * Generate content ideas
   */
  @Post('workspaces/:workspaceId/generate/ideas')
  @RequireCapability('posts:draft')
  @HttpCode(HttpStatus.OK)
  async generateIdeas(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() dto: GenerateIdeasDto,
  ) {
    const { result, usage } = await this.aiTokenService.executeWithTokens(
      workspaceId,
      user.userId,
      'generate_ideas',
      dto.platform,
      `Ideas for niche: ${dto.niche.substring(0, 100)}`,
      async () => {
        const ideas = await this.groqService.generateIdeas({
          niche: dto.niche,
          platform: dto.platform,
          count: dto.count,
          contentType: dto.contentType,
        });
        return { result: ideas };
      },
    );

    return { ideas: result, usage };
  }

  /**
   * Generate YouTube video metadata (title, description, tags)
   */
  @Post('workspaces/:workspaceId/generate/youtube-metadata')
  @RequireCapability('posts:draft')
  @HttpCode(HttpStatus.OK)
  async generateYouTubeMetadata(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() dto: GenerateYouTubeMetadataDto,
  ) {
    const { result, usage } = await this.aiTokenService.executeWithTokens(
      workspaceId,
      user.userId,
      'generate_youtube_metadata',
      'youtube',
      `YouTube metadata for: ${dto.videoDescription.substring(0, 100)}`,
      async () => {
        const metadata = await this.groqService.generateYouTubeMetadata({
          videoDescription: dto.videoDescription,
          targetAudience: dto.targetAudience,
        });
        return { result: metadata };
      },
    );

    return { ...result, usage };
  }

  /**
   * Repurpose content from one platform to another
   */
  @Post('workspaces/:workspaceId/repurpose')
  @RequireCapability('posts:draft')
  @HttpCode(HttpStatus.OK)
  async repurposeContent(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() dto: RepurposeContentDto,
  ) {
    const source = await this.brandVoice.loadPromptSource(workspaceId);
    const voice = brandVoicePrompt({
      ...source,
      platform: dto.targetPlatform,
    });
    const { result, usage } = await this.aiTokenService.executeWithTokens(
      workspaceId,
      user.userId,
      'repurpose_content',
      dto.targetPlatform,
      `Repurpose from ${dto.sourcePlatform} to ${dto.targetPlatform}`,
      async () => {
        const { system, user: prompt } = this.groqService.buildRepurposePrompt({
          originalContent: dto.originalContent,
          sourcePlatform: dto.sourcePlatform,
          targetPlatform: dto.targetPlatform,
          voice,
        });
        const content = await this.write(system, prompt);
        return { result: content, outputLength: content.length };
      },
    );

    return { content: result, usage };
  }

  /**
   * Improve an existing post
   */
  @Post('workspaces/:workspaceId/improve')
  @RequireCapability('posts:draft')
  @HttpCode(HttpStatus.OK)
  async improvePost(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() dto: ImprovePostDto,
  ) {
    const source = await this.brandVoice.loadPromptSource(workspaceId);
    const voice = brandVoicePrompt({ ...source, platform: dto.platform });
    const { result, usage } = await this.aiTokenService.executeWithTokens(
      workspaceId,
      user.userId,
      'improve_post',
      dto.platform,
      `Improve post: ${dto.originalPost.substring(0, 100)}`,
      async () => {
        const { system, user: prompt } = this.groqService.buildImprovePrompt({
          originalPost: dto.originalPost,
          platform: dto.platform,
          improvementFocus: dto.improvementFocus,
          voice,
        });
        const content = await this.write(system, prompt);
        return { result: content, outputLength: content.length };
      },
    );

    return { content: result, usage };
  }

  /**
   * Generate a thread (Twitter/Threads)
   */
  @Post('workspaces/:workspaceId/generate/thread')
  @RequireCapability('posts:draft')
  @HttpCode(HttpStatus.OK)
  async generateThread(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() dto: GenerateThreadDto,
  ) {
    const { result, usage } = await this.aiTokenService.executeWithTokens(
      workspaceId,
      user.userId,
      'generate_thread',
      dto.platform,
      `Thread about: ${dto.topic.substring(0, 100)}`,
      async () => {
        const posts = await this.groqService.generateThread({
          topic: dto.topic,
          platform: dto.platform,
          postCount: dto.postCount,
        });
        return { result: posts, outputLength: posts.join(' ').length };
      },
    );

    return { posts: result, usage };
  }

  /**
   * Generate a social media bio
   */
  @Post('workspaces/:workspaceId/generate/bio')
  @RequireCapability('posts:draft')
  @HttpCode(HttpStatus.OK)
  async generateBio(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() dto: GenerateBioDto,
  ) {
    const { result, usage } = await this.aiTokenService.executeWithTokens(
      workspaceId,
      user.userId,
      'generate_bio',
      dto.platform,
      `Bio: ${dto.description.substring(0, 100)}`,
      async () => {
        const content = await this.groqService.generateBio({
          description: dto.description,
          platform: dto.platform,
          keywords: dto.keywords,
        });
        return { result: content, outputLength: content.length };
      },
    );

    return { content: result, usage };
  }

  /**
   * Translate content to another language
   */
  @Post('workspaces/:workspaceId/translate')
  @RequireCapability('posts:draft')
  @HttpCode(HttpStatus.OK)
  async translateContent(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() dto: TranslateContentDto,
  ) {
    // Not the voice block (a translation keeps the post's own tone), only the
    // brand's name, which must come back untranslated. Read before metering.
    const source = await this.brandVoice.loadPromptSource(workspaceId);
    const brandName = usableBrandName(source.brandName);
    const { result, usage } = await this.aiTokenService.executeWithTokens(
      workspaceId,
      user.userId,
      'translate_content',
      dto.platform,
      `Translate to ${dto.targetLanguage}`,
      async () => {
        const { system, user: prompt } = this.groqService.buildTranslatePrompt({
          content: dto.content,
          targetLanguage: dto.targetLanguage,
          platform: dto.platform,
          keep: brandName ? [brandName] : [],
        });
        const content = await this.write(system, prompt);
        return { result: content, outputLength: content.length };
      },
    );

    return { content: result, usage };
  }

  /**
   * Generate multiple variations of a post
   */
  @Post('workspaces/:workspaceId/generate/variations')
  @RequireCapability('posts:draft')
  @HttpCode(HttpStatus.OK)
  async generateVariations(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() dto: GenerateVariationsDto,
  ) {
    const { result, usage } = await this.aiTokenService.executeWithTokens(
      workspaceId,
      user.userId,
      'generate_variations',
      dto.platform,
      `Variations of: ${dto.content.substring(0, 100)}`,
      async () => {
        const variations = await this.groqService.generateVariations(
          dto.content,
          dto.platform,
          dto.count,
        );
        return {
          result: variations,
          outputLength: variations.join(' ').length,
        };
      },
    );

    return { variations: result, usage };
  }

  /**
   * Generate 1–4 distinct captions from a single idea (composer AI assist).
   * Routed through ComposerAiService → AiTextService (Gemini primary, Groq
   * fallback). Billed as one unit regardless of count, mirroring per-channel.
   */
  @Post('workspaces/:workspaceId/generate/caption-variants')
  @RequireCapability('posts:draft')
  @HttpCode(HttpStatus.OK)
  async generateCaptionVariants(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() dto: GenerateCaptionVariantsDto,
  ) {
    return this.composerAiService.generateCaptionVariants(
      workspaceId,
      user.userId,
      {
        description: dto.description,
        platform: dto.platform,
        tone: dto.tone,
        count: dto.count ?? 1,
      },
    );
  }

  /**
   * Generate one tailored caption per platform (composer AI assist).
   * Metered as a single billable unit regardless of how many platforms
   * are requested.
   */
  @Post('workspaces/:workspaceId/generate/per-channel')
  @RequireCapability('posts:draft')
  @HttpCode(HttpStatus.OK)
  generatePerChannel(
    @Param('workspaceId') workspaceId: string,
    @Body() dto: GeneratePerChannelDto,
    @CurrentUser() user: { userId: string },
  ) {
    return this.composerAiService.generatePerChannel(
      workspaceId,
      user.userId,
      dto,
    );
  }

  /**
   * Draft a reply for an inbox conversation (comments/DMs). Single unit,
   * Gemini-primary via InboxAiService.
   */
  @Post('workspaces/:workspaceId/inbox/suggest-reply')
  @RequireCapability('inbox:reply')
  @HttpCode(HttpStatus.OK)
  async suggestReply(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() dto: SuggestReplyDto,
  ) {
    assertSuggestReplyInput(dto);
    return this.inboxAiService.suggestReply(workspaceId, user.userId, {
      conversationId: dto.conversationId,
      commentId: dto.commentId,
      platform: dto.platform,
      messages: dto.messages,
      instruction: dto.instruction ?? 'suggest',
      draft: dto.draft,
    });
  }

  /**
   * Three short one-tap replies to a comment. Metered as one suggest_reply
   * unit.
   */
  @Post('workspaces/:workspaceId/inbox/quick-replies')
  @RequireCapability('inbox:reply')
  @HttpCode(HttpStatus.OK)
  async quickReplies(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() dto: QuickRepliesDto,
  ) {
    return this.inboxAiService.quickReplies(workspaceId, user.userId, {
      conversationId: dto.conversationId,
      commentId: dto.commentId,
    });
  }

  /**
   * Analyze a post and get improvement suggestions
   */
  @Post('workspaces/:workspaceId/analyze')
  @RequireCapability('posts:draft')
  @HttpCode(HttpStatus.OK)
  async analyzePost(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() dto: AnalyzePostDto,
  ) {
    const { result, usage } = await this.aiTokenService.executeWithTokens(
      workspaceId,
      user.userId,
      'analyze_post',
      dto.platform,
      `Analyze post: ${dto.content.substring(0, 100)}`,
      async () => {
        const analysis = await this.groqService.analyzePost(
          dto.content,
          dto.platform,
        );
        return { result: analysis };
      },
    );

    return { ...result, usage };
  }

  // ==========================================================================
  // Speech-to-Text (Voice Input)
  // ==========================================================================

  /**
   * Get STT service info
   */
  @Get('stt/info')
  @HttpCode(HttpStatus.OK)
  getSttInfo() {
    return {
      configured: this.sttService.isReady(),
      supportedFormats: this.sttService.getSupportedFormats(),
      maxDurationSeconds: this.sttService.getMaxDuration(),
      tokenCost: AI_OPERATION_COSTS.speech_to_text,
    };
  }

  /**
   * Transcribe audio to text, with per-word timings.
   * Max duration: 3 minutes
   * Supported formats: MP3, WAV, WebM, OGG, M4A
   *
   * Basic and up (`media:video-edit`): this is the one server-side step of
   * the video editor (auto-captions); the rest of the editor renders in the
   * browser. Metered in AI credits on top of the gate, as before.
   *
   * The route is shared. Inbox voice replies (`inbox:use`, Basic) and
   * Maestro's voice input (`maestro:use`, Pro) post here too and already sit
   * at or above Basic, so the gate changes nothing for them. Composer
   * dictation (the mic in the composer's Maestro panel) also posts here; it
   * waits on Maestro's launch, and once live it is Basic and up through this
   * gate. Splitting a captions-only route would be the way to change that.
   */
  @Post('workspaces/:workspaceId/transcribe')
  @RequireCapability('posts:draft')
  @RequiresFeature('media:video-edit')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(
    FileInterceptor('audio', {
      limits: {
        fileSize: 25 * 1024 * 1024, // 25MB max
      },
    }),
  )
  async transcribeAudio(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string },
    @UploadedFile() file: Express.Multer.File,
    @Body('durationSeconds') durationSeconds?: string,
    @Body('languageCode') languageCode?: string,
  ): Promise<TranscribeResponse> {
    if (!file) {
      throw new BadRequestException('No audio file provided');
    }

    // Parse duration if provided (for client-side validation backup)
    const duration = durationSeconds ? parseFloat(durationSeconds) : undefined;

    // Validate audio file
    const validation = this.sttService.validateAudioFile(file, duration);
    if (!validation.valid) {
      throw new BadRequestException(validation.error);
    }

    const { result, usage } = await this.aiTokenService.executeWithTokens(
      workspaceId,
      user.userId,
      'speech_to_text',
      undefined,
      `Voice transcription: ${file.originalname}`,
      async () => {
        const transcription = await this.sttService.transcribeFile(file, {
          languageCode,
        });
        return {
          result: transcription,
          outputLength: transcription.text.length,
        };
      },
    );

    return {
      text: result.text,
      language: result.language,
      durationSeconds: result.durationSeconds,
      words: result.words,
      usage,
    };
  }
}
