import { HttpException, Injectable, Logger } from '@nestjs/common';
import { AiTokenService } from '../services/ai-token.service';
import { LibraryIngestService } from '../../media-library/services/library-ingest.service';
import { StorageQuotaService } from '../../media-library/services/storage-quota.service';
import { BrandKitService } from '../../brand-kit/brand-kit.service';
import { fetchPublicMedia } from '../../common/net/public-fetch';
import { toReferencePng } from '../../media/image-tools';
import {
  IMAGE_MODELS,
  IMAGE_OPERATIONS,
  IMAGE_SIZES,
  MAX_PROMPT_CHARS,
  MAX_REFERENCE_IMAGES,
  REFERENCE_MAX_EDGE,
  imageGenerationCost,
  type ImageAspect,
  type ImageModelKey,
  type ImageModelName,
  type ImageQuality,
} from './image-generation.constants';
import {
  ImagePromptEnhancer,
  type BrandKitHint,
  type EnhancedPrompt,
} from './image-prompt-enhancer';
import {
  ImageProviderError,
  WorkersAiImageClient,
} from './workers-ai-image.client';

export interface GenerateImageInput {
  workspaceId: string;
  userId: string;
  /** The person's own words. Becomes the Library item's name. */
  prompt: string;
  /** What it is for: "Instagram post", "YouTube thumbnail"… */
  purpose?: string;
  aspect?: ImageAspect;
  /** 'high' forces dev, 'standard' forces klein, 'auto' lets the pipeline pick. */
  quality?: ImageQuality;
  /** https URLs of pictures to work from (at most 4). */
  referenceImageUrls?: string[];
  /** Send the words exactly as given: no enhancement, no brand colours. */
  exactPrompt?: boolean;
}

export interface GeneratedImage {
  url: string;
  width: number;
  height: number;
  libraryItemId: string;
  model: ImageModelName;
  aspect: ImageAspect;
}

export type ImageGenerationFailure =
  | 'not_configured'
  | 'invalid'
  | 'credits'
  | 'reference'
  | 'storage'
  | 'provider'
  | 'failed';

/** Never carries the enhanced prompt: it is the pipeline's, not the user's. */
export type ImageGenerationResult =
  | { ok: true; image: GeneratedImage }
  | { ok: false; code: ImageGenerationFailure; message: string };

export const NOT_CONFIGURED_MESSAGE =
  "Image generation isn't set up on this server yet.";

/** The tag a generated picture carries in the Library. */
export const AI_GENERATED_TAG = 'ai-generated';

/** A reference picture is a few MB at most; refuse anything past this. */
const REFERENCE_MAX_BYTES = 20 * 1024 * 1024;
const REFERENCE_TIMEOUT_MS = 20_000;
/** The Library name column is varchar(255). */
const NAME_MAX_CHARS = 200;

/** A failure with the words to show; thrown inside the pipeline only. */
class GenerationRefusal extends Error {
  constructor(
    readonly code: ImageGenerationFailure,
    message: string,
  ) {
    super(message);
  }
}

/** The message of a Nest HttpException, whatever shape its body has. */
function httpMessage(err: HttpException): string {
  const body = err.getResponse();
  if (typeof body === 'string') return body;
  const message = (body as { message?: unknown })?.message;
  if (Array.isArray(message)) return message.map(String).join(' ');
  return typeof message === 'string' ? message : err.message;
}

/** The person's prompt as a Library item name: one line, bounded. */
export function libraryNameFor(prompt: string): string {
  const line = prompt.replace(/\s+/g, ' ').trim();
  return [...line].slice(0, NAME_MAX_CHARS).join('').trim() || 'AI image';
}

/**
 * Which model runs: the caller's quality setting first ('high' = dev,
 * 'standard' = klein), otherwise the enhancer's pick. Reference images do
 * not force dev: klein 9B takes up to 4 of them too.
 */
export function chooseModel(
  quality: ImageQuality | undefined,
  enhancerPick: ImageModelKey,
): ImageModelKey {
  if (quality === 'high') return 'dev';
  if (quality === 'standard') return 'klein';
  return enhancerPick;
}

/** The model a request can at cheapest run on: 'high' is dev, else klein. */
function floorModel(quality: ImageQuality | undefined): ImageModelKey {
  return quality === 'high' ? 'dev' : 'klein';
}

/**
 * The least this request can cost, known before the enhancer runs. For a
 * forced dev with no aspect yet, square: the cheapest dev size.
 */
export function floorCost(
  input: Pick<GenerateImageInput, 'quality' | 'aspect'>,
  referenceCount: number,
): number {
  return imageGenerationCost(
    floorModel(input.quality),
    input.aspect ?? 'square',
    referenceCount,
  );
}

/**
 * Image generation, for anything that needs a picture made: Maestro's
 * generate_image today, composer image generation and video stills later.
 *
 *   prompt -> hidden enhancement (skipped for exactPrompt) -> model choice
 *   -> reference images fetched (SSRF-guarded) and shrunk under 512 px
 *   -> FLUX.2 on Workers AI -> R2 + a Library item -> credits charged.
 *
 * Never throws for an expected failure: the result says what went wrong in
 * a sentence a user can read. Credits are charged only when an image came
 * back AND was saved.
 */
@Injectable()
export class ImageGenerationService {
  private readonly logger = new Logger(ImageGenerationService.name);

  /**
   * Fetch one reference URL. The URL comes from a model's arguments, so it
   * goes through the SSRF guard (public hosts only, every redirect
   * re-checked, body capped). Overridable in specs.
   */
  fetchReference = (url: string): Promise<Response> =>
    fetchPublicMedia(url, {
      httpsOnly: true,
      maxBytes: REFERENCE_MAX_BYTES,
      signal: AbortSignal.timeout(REFERENCE_TIMEOUT_MS),
    });

  constructor(
    private readonly client: WorkersAiImageClient,
    private readonly enhancer: ImagePromptEnhancer,
    private readonly tokens: AiTokenService,
    private readonly ingest: LibraryIngestService,
    private readonly quota: StorageQuotaService,
    private readonly brandKit: BrandKitService,
  ) {}

  isConfigured(): boolean {
    return this.client.isConfigured();
  }

  async generate(input: GenerateImageInput): Promise<ImageGenerationResult> {
    try {
      return { ok: true, image: await this.run(input) };
    } catch (err) {
      if (err instanceof GenerationRefusal) {
        return { ok: false, code: err.code, message: err.message };
      }
      if (err instanceof ImageProviderError) {
        return { ok: false, code: 'provider', message: err.message };
      }
      if (err instanceof HttpException) {
        // The credit refusals (403 not in plan, 400 daily cap / exhausted)
        // and the Library's own (413 storage full, 415…) carry plain copy.
        const status = err.getStatus();
        return {
          ok: false,
          code: status === 413 ? 'storage' : 'failed',
          message: httpMessage(err),
        };
      }
      this.logger.error(
        `Image generation failed: ${err instanceof Error ? err.name : 'Error'}`,
      );
      return {
        ok: false,
        code: 'failed',
        message: 'The image could not be made. Try again in a moment.',
      };
    }
  }

  private async run(input: GenerateImageInput): Promise<GeneratedImage> {
    if (!this.client.isConfigured()) {
      throw new GenerationRefusal('not_configured', NOT_CONFIGURED_MESSAGE);
    }
    const prompt = input.prompt?.trim() ?? '';
    if (!prompt) {
      throw new GenerationRefusal('invalid', 'Say what the image should show.');
    }
    if (prompt.length > MAX_PROMPT_CHARS) {
      throw new GenerationRefusal(
        'invalid',
        `That description is too long. Keep it under ${MAX_PROMPT_CHARS} characters.`,
      );
    }
    const urls = [...new Set(input.referenceImageUrls ?? [])].filter(Boolean);
    if (urls.length > MAX_REFERENCE_IMAGES) {
      throw new GenerationRefusal(
        'invalid',
        `At most ${MAX_REFERENCE_IMAGES} reference images can be used at once.`,
      );
    }

    // Refuse before any paid call: the cheapest image this request can
    // become must be affordable, and the Library must have room for it.
    const floor = await this.tokens.checkTokens(
      input.workspaceId,
      IMAGE_OPERATIONS[floorModel(input.quality)],
      floorCost(input, urls.length),
    );
    if (!floor.hasAccess) {
      throw new GenerationRefusal(
        'credits',
        floor.message ?? 'Not enough AI credits to make an image.',
      );
    }
    await this.quota.assertCanStore(input.workspaceId, 1);

    const references = await this.loadReferences(urls);
    const plan = await this.plan(input, prompt, references.length);
    const aspect = plan.aspect;
    const size = IMAGE_SIZES[aspect];
    const model = await this.affordableModel(
      input,
      chooseModel(input.quality, plan.model),
      aspect,
      references.length,
    );
    // The price of exactly what is sent below (model, size, references), so
    // the charge can never be less than what was generated.
    const cost = imageGenerationCost(model, aspect, references.length);

    // BYOK workspaces are billed too: a Maestro BYOK key pays for the agent's
    // Anthropic tokens only. Workers AI (and the enhancer) run on OUR
    // accounts, so every image spends plan credits, BYOK or not.
    const { result } = await this.tokens.executeWithTokens(
      input.workspaceId,
      input.userId,
      IMAGE_OPERATIONS[model],
      input.purpose,
      // The person's words, never the enhanced prompt.
      libraryNameFor(prompt),
      async () => {
        const bytes = await this.client.generate({
          model,
          prompt: plan.prompt,
          width: size.width,
          height: size.height,
          references,
        });
        const { upload, libraryItem } = await this.ingest.ingestBuffer({
          workspaceId: input.workspaceId,
          userId: input.userId,
          buffer: bytes,
          // The extension is dropped by the Library; it keeps a dot in the
          // prompt from being read as one.
          originalName: `${libraryNameFor(prompt)}.png`,
          resourceType: 'image',
          tags: [AI_GENERATED_TAG],
        });
        if (!libraryItem) {
          throw new GenerationRefusal(
            'storage',
            'The image was made but could not be saved to the Library.',
          );
        }
        const image: GeneratedImage = {
          url: upload.secureUrl,
          width: upload.width ?? size.width,
          height: upload.height ?? size.height,
          libraryItemId: libraryItem.id,
          model: IMAGE_MODELS[model].name,
          aspect,
        };
        return {
          result: image,
          tokensUsed: cost,
          apiInputTokens: plan.inputTokens,
          apiOutputTokens: plan.outputTokens,
        };
      },
      { tokensRequired: cost },
    );
    return result;
  }

  /**
   * The model to run, re-checked against the allowance now that the model,
   * size and references are known (and before any Cloudflare call). An
   * unaffordable dev falls back to klein unless the person asked for
   * 'high'; then, and whenever even the pick is unaffordable, it refuses
   * with the credits message.
   */
  private async affordableModel(
    input: GenerateImageInput,
    picked: ImageModelKey,
    aspect: ImageAspect,
    referenceCount: number,
  ): Promise<ImageModelKey> {
    const check = (model: ImageModelKey) =>
      this.tokens.checkTokens(
        input.workspaceId,
        IMAGE_OPERATIONS[model],
        imageGenerationCost(model, aspect, referenceCount),
      );
    const first = await check(picked);
    if (first.hasAccess) return picked;
    if (picked === 'dev' && input.quality !== 'high') {
      const klein = await check('klein');
      if (klein.hasAccess) return 'klein';
    }
    throw new GenerationRefusal(
      'credits',
      first.message ?? 'Not enough AI credits to make this image.',
    );
  }

  /** The model prompt, model pick and aspect: enhanced, or exact. */
  private async plan(
    input: GenerateImageInput,
    prompt: string,
    referenceCount: number,
  ): Promise<EnhancedPrompt> {
    if (input.exactPrompt) {
      return {
        prompt,
        model: 'klein',
        aspect: input.aspect ?? 'square',
        reason: 'exact prompt',
        enhanced: false,
        inputTokens: 0,
        outputTokens: 0,
      };
    }
    return this.enhancer.enhance({
      prompt,
      purpose: input.purpose,
      aspect: input.aspect,
      referenceCount,
      brandKit: await this.brandKitHint(input.workspaceId),
    });
  }

  /** The workspace's brand colours, or null; a read failure is no kit. */
  private async brandKitHint(
    workspaceId: string,
  ): Promise<BrandKitHint | null> {
    try {
      const kit = await this.brandKit.get(workspaceId, undefined);
      return kit.colors.length ? { colors: kit.colors } : null;
    } catch {
      return null;
    }
  }

  /** Each reference as a PNG inside 511x511, in order. */
  private async loadReferences(urls: string[]): Promise<Buffer[]> {
    const out: Buffer[] = [];
    for (const [i, url] of urls.entries()) {
      const which =
        urls.length > 1 ? `Reference image ${i + 1}` : 'The reference image';
      if (!/^https:\/\//i.test(url)) {
        throw new GenerationRefusal(
          'reference',
          `${which} is not an https:// link.`,
        );
      }
      let raw: Buffer;
      try {
        const res = await this.fetchReference(url);
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          throw new Error(`HTTP ${res.status}`);
        }
        raw = Buffer.from(await res.arrayBuffer());
      } catch {
        throw new GenerationRefusal(
          'reference',
          `${which} could not be downloaded.`,
        );
      }
      try {
        out.push(await toReferencePng(raw, REFERENCE_MAX_EDGE));
      } catch {
        throw new GenerationRefusal(
          'reference',
          `${which} is not a picture that can be read.`,
        );
      }
    }
    return out;
  }
}
