import { HttpException, Injectable, Logger } from '@nestjs/common';
import { AiTokenService } from '../services/ai-token.service';
import { LibraryIngestService } from '../../media-library/services/library-ingest.service';
import { StorageQuotaService } from '../../media-library/services/storage-quota.service';
import { BrandKitService } from '../../brand-kit/brand-kit.service';
import { fetchPublicMedia } from '../../common/net/public-fetch';
import { toReferencePng } from '../../media/image-tools';
import { WorkSlots } from '../../media/image-slots';
import {
  IMAGE_ASPECTS,
  IMAGE_BATCH_CONCURRENCY,
  MAX_BATCH_IMAGES,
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
  type ImageStyle,
  OVERLAY_LIMITS,
  type OverlayText,
} from './image-generation.constants';
import {
  ImagePromptEnhancer,
  type BrandKitHint,
  type EnhancedPrompt,
  withOverlayText,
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
  /** 'branded': a finished post graphic (always dev). Default 'simple'. */
  style?: ImageStyle;
  /** Branded only: the exact text to show (see OVERLAY_LIMITS). */
  overlayText?: OverlayText;
  /** Branded only: put the brand kit's logo on it (as reference image 0). */
  includeLogo?: boolean;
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
  | {
      ok: true;
      image: GeneratedImage;
      /** The logo was asked for but the brand kit has none (or it would not load). */
      logoMissing?: true;
    }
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

/** One image of a batch: everything but the tenant and the shared purpose. */
export type BatchImageItem = Omit<
  GenerateImageInput,
  'workspaceId' | 'userId' | 'purpose'
>;

export interface GenerateImageBatchInput {
  workspaceId: string;
  userId: string;
  purpose?: string;
  items: BatchImageItem[];
}

/** One item's live state, sent whole on every change. `index` is 0-based. */
export interface BatchItemStatus {
  index: number;
  prompt: string;
  status: 'queued' | 'generating' | 'done' | 'failed';
  image?: GeneratedImage;
  message?: string;
}

/** One item's outcome. `index` is 0-based, in the order asked. */
export interface BatchItemResult {
  index: number;
  prompt: string;
  ok: boolean;
  image?: GeneratedImage;
  message?: string;
  logoMissing?: true;
}

/** Never carries an enhanced prompt. */
export type ImageBatchResult =
  | { ok: true; items: BatchItemResult[] }
  | { ok: false; message: string };

/**
 * The credits a batch has to spare beyond what its items reserved. An auto
 * item whose enhancer picked dev may take the extra from here; when there
 * is not enough, it runs on klein, so no other item ever goes short.
 */
class BatchBudget {
  constructor(private slack: number) {}

  take(amount: number): boolean {
    if (amount > this.slack) return false;
    this.slack -= amount;
    return true;
  }

  release(amount: number): void {
    if (amount > 0) this.slack += amount;
  }
}

/** A batch item's share of the batch's credits. */
interface BatchSlot {
  /** Credits set aside for this item; what it does not spend is released. */
  held: number;
  budget: BatchBudget;
  variation?: { index: number; total: number };
}

/**
 * The most an item can cost before its prompt is enhanced: dev at its
 * aspect (or the dearest one when not chosen yet) when it can only run on
 * dev, otherwise klein. A logo counts as a reference: it may be there.
 */
export function reservationFor(input: GenerateImageInput): number {
  const refs =
    new Set(input.referenceImageUrls ?? []).size +
    (input.style === 'branded' && input.includeLogo === true ? 1 : 0);
  if (!devOnly(input)) return imageGenerationCost('klein', 'square', refs);
  if (input.aspect) return imageGenerationCost('dev', input.aspect, refs);
  return Math.max(
    ...IMAGE_ASPECTS.map((aspect) => imageGenerationCost('dev', aspect, refs)),
  );
}

/**
 * The model a batch item runs on, within its share: what it picked when the
 * price fits what it holds, or what the batch can spare on top; otherwise
 * klein for an auto pick. A dev-only item always fits (it reserved dev).
 * Takes the price out of `held`, leaving the rest to be released.
 */
function batchModel(
  input: GenerateImageInput,
  picked: ImageModelKey,
  aspect: ImageAspect,
  referenceCount: number,
  slot: BatchSlot,
): ImageModelKey {
  const cost = (m: ImageModelKey) =>
    imageGenerationCost(m, aspect, referenceCount);
  const fits = (m: ImageModelKey): boolean => {
    const price = cost(m);
    if (price <= slot.held) {
      slot.held -= price;
      return true;
    }
    if (slot.budget.take(price - slot.held)) {
      slot.held = 0;
      return true;
    }
    return false;
  };
  if (fits(picked)) return picked;
  if (picked === 'dev' && !devOnly(input) && fits('klein')) return 'klein';
  throw new GenerationRefusal(
    'credits',
    'Not enough AI credits left for this image.',
  );
}

/**
 * Variation k of n for an item whose prompt is asked for more than once, so
 * the enhancer makes each take clearly different. Others: none.
 */
export function variationsOf(
  inputs: Pick<GenerateImageInput, 'prompt'>[],
): Array<{ index: number; total: number } | undefined> {
  const key = (p: string | undefined) =>
    (p ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  const totals = new Map<string, number>();
  for (const i of inputs)
    totals.set(key(i.prompt), (totals.get(key(i.prompt)) ?? 0) + 1);
  const seen = new Map<string, number>();
  return inputs.map((i) => {
    const k = key(i.prompt);
    const total = totals.get(k) ?? 1;
    if (total < 2) return undefined;
    const index = (seen.get(k) ?? 0) + 1;
    seen.set(k, index);
    return { index, total };
  });
}

/**
 * "You have credits for N of M images…": N is how many of the batch's
 * items, in order, the balance covers. A plan without AI keeps its own
 * message.
 */
export function batchCreditsMessage(
  check: {
    tokensAvailable: number;
    monthlyLimit: number;
    limitedBy: 'monthly' | 'daily' | null;
    message?: string;
  },
  reserved: number[],
): string {
  if (check.monthlyLimit === 0 && check.message) return check.message;
  let left = Math.max(0, check.tokensAvailable);
  let n = 0;
  for (const price of reserved) {
    if (price > left) break;
    left -= price;
    n += 1;
  }
  const total = reserved.reduce((sum, p) => sum + p, 0);
  const m = reserved.length;
  return `You have credits for ${n} of ${m} images${
    check.limitedBy === 'daily' ? ' today' : ''
  }: these need ${total} credits and ${Math.max(0, check.tokensAvailable)} are left. Ask for ${
    n > 0 ? `${n} or fewer` : 'fewer'
  } images, or add AI credits.`;
}

/** What the pipeline reads from the brand kit. */
interface BrandKitRead {
  colors: string[];
  logoUrl: string | null;
}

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
  style: ImageStyle = 'simple',
): ImageModelKey {
  // A branded graphic carries text: only dev renders it reliably.
  if (style === 'branded') return 'dev';
  if (quality === 'high') return 'dev';
  if (quality === 'standard') return 'klein';
  return enhancerPick;
}

/** True when the request can only run on dev: 'high', or a branded graphic. */
function devOnly(
  input: Pick<GenerateImageInput, 'quality' | 'style'>,
): boolean {
  return input.quality === 'high' || input.style === 'branded';
}

/** The model a request can at cheapest run on. */
function floorModel(
  input: Pick<GenerateImageInput, 'quality' | 'style'>,
): ImageModelKey {
  return devOnly(input) ? 'dev' : 'klein';
}

/**
 * The overlay, trimmed, or null when there is no headline. Refuses a line
 * over its cap rather than cutting it: the text must appear as written.
 */
export function normaliseOverlay(
  raw: OverlayText | undefined,
): OverlayText | null {
  if (!raw) return null;
  const out: OverlayText = { headline: (raw.headline ?? '').trim() };
  const subline = raw.subline?.trim();
  const cta = raw.cta?.trim();
  if (subline) out.subline = subline;
  if (cta) out.cta = cta;
  for (const key of ['headline', 'subline', 'cta'] as const) {
    const value = out[key];
    if (value && [...value].length > OVERLAY_LIMITS[key]) {
      throw new GenerationRefusal(
        'invalid',
        `The ${key === 'cta' ? 'call to action' : key} is too long for a post graphic. Keep it under ${OVERLAY_LIMITS[key]} characters.`,
      );
    }
  }
  return out.headline ? out : null;
}

/**
 * The least this request can cost, known before the enhancer runs. For a
 * forced dev with no aspect yet, square: the cheapest dev size.
 */
export function floorCost(
  input: Pick<GenerateImageInput, 'quality' | 'aspect' | 'style'>,
  referenceCount: number,
): number {
  return imageGenerationCost(
    floorModel(input),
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
      return { ok: true, ...(await this.run(input)) };
    } catch (err) {
      return this.failureOf(err);
    }
  }

  /** Any failure of one image, as the result a user can be shown. */
  private failureOf(
    err: unknown,
  ): Extract<ImageGenerationResult, { ok: false }> {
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

  /**
   * Several images in one go (at most MAX_BATCH_IMAGES), each with its own
   * prompt and settings.
   *
   * All or nothing on credits: the whole batch is priced (each item at the
   * most it can cost before its prompt is enhanced) and checked BEFORE any
   * of it runs, so a batch never stops half-way for want of credits. Each
   * image is still charged on its own, after it is saved, at what it
   * really cost.
   *
   * Runs IMAGE_BATCH_CONCURRENCY at a time, first come first served; one
   * failing image never stops the others. `onProgress` gets a full snapshot
   * of every item on each status change (queued -> generating -> done or
   * failed).
   */
  async generateBatch(
    batch: GenerateImageBatchInput,
    onProgress?: (items: BatchItemStatus[]) => void,
  ): Promise<ImageBatchResult> {
    const items = batch.items;
    if (items.length === 0 || items.length > MAX_BATCH_IMAGES) {
      return {
        ok: false,
        message: `Ask for between 1 and ${MAX_BATCH_IMAGES} images at a time.`,
      };
    }
    if (!this.client.isConfigured()) {
      return { ok: false, message: NOT_CONFIGURED_MESSAGE };
    }

    const inputs: GenerateImageInput[] = items.map((item) => ({
      ...item,
      workspaceId: batch.workspaceId,
      userId: batch.userId,
      ...(batch.purpose ? { purpose: batch.purpose } : {}),
    }));
    const reserved = inputs.map(reservationFor);
    const total = reserved.reduce((sum, n) => sum + n, 0);
    const check = await this.tokens.checkTokens(
      batch.workspaceId,
      IMAGE_OPERATIONS.klein,
      total,
    );
    if (!check.hasAccess) {
      return { ok: false, message: batchCreditsMessage(check, reserved) };
    }
    try {
      await this.quota.assertCanStore(batch.workspaceId, 1);
    } catch (err) {
      return { ok: false, message: this.failureOf(err).message };
    }

    const budget = new BatchBudget(check.tokensAvailable - total);
    const variations = variationsOf(inputs);
    const status: BatchItemStatus[] = inputs.map((input, index) => ({
      index,
      prompt: input.prompt?.trim() ?? '',
      status: 'queued',
    }));
    const emit = () => {
      if (!onProgress) return;
      try {
        onProgress(status.map((s) => ({ ...s })));
      } catch {
        // A listener that throws must not fail the batch.
      }
    };
    emit();

    const slots = new WorkSlots(IMAGE_BATCH_CONCURRENCY);
    const results = await Promise.all(
      inputs.map((input, index) =>
        slots.run(async (): Promise<BatchItemResult> => {
          status[index] = { ...status[index], status: 'generating' };
          emit();
          const slot: BatchSlot = {
            held: reserved[index],
            budget,
            variation: variations[index],
          };
          let outcome: ImageGenerationResult;
          try {
            outcome = { ok: true, ...(await this.run(input, slot)) };
          } catch (err) {
            outcome = this.failureOf(err);
          }
          // Whatever this item did not spend, a later one may.
          budget.release(slot.held);
          slot.held = 0;
          const prompt = status[index].prompt;
          if (outcome.ok) {
            status[index] = {
              index,
              prompt,
              status: 'done',
              image: outcome.image,
            };
            emit();
            return {
              index,
              prompt,
              ok: true,
              image: outcome.image,
              ...(outcome.logoMissing ? { logoMissing: true as const } : {}),
            };
          }
          status[index] = {
            index,
            prompt,
            status: 'failed',
            message: outcome.message,
          };
          emit();
          return { index, prompt, ok: false, message: outcome.message };
        }),
      ),
    );
    return { ok: true, items: results };
  }

  private async run(
    input: GenerateImageInput,
    /** Set inside a batch: its credits were checked for the whole batch. */
    slot?: BatchSlot,
  ): Promise<{ image: GeneratedImage; logoMissing?: true }> {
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
    const branded = input.style === 'branded';
    const overlay = branded ? normaliseOverlay(input.overlayText) : null;
    const urls = [...new Set(input.referenceImageUrls ?? [])].filter(Boolean);
    // The kit: its colours for the enhancer, its logo for a branded graphic.
    const wantsLogo = branded && input.includeLogo === true;
    const kit =
      !input.exactPrompt || wantsLogo
        ? await this.readBrandKit(input.workspaceId)
        : null;
    const logoUrl = wantsLogo ? (kit?.logoUrl ?? null) : null;
    const slots = MAX_REFERENCE_IMAGES - (logoUrl ? 1 : 0);
    if (urls.length > slots) {
      throw new GenerationRefusal(
        'invalid',
        logoUrl
          ? `With the logo, at most ${slots} other reference images can be used.`
          : `At most ${MAX_REFERENCE_IMAGES} reference images can be used at once.`,
      );
    }

    // Refuse before any paid call: the cheapest image this request can
    // become must be affordable, and the Library must have room for it. A
    // batch has already checked both for all of its images.
    if (!slot) {
      const floor = await this.tokens.checkTokens(
        input.workspaceId,
        IMAGE_OPERATIONS[floorModel(input)],
        floorCost(input, urls.length + (logoUrl ? 1 : 0)),
      );
      if (!floor.hasAccess) {
        throw new GenerationRefusal(
          'credits',
          floor.message ?? 'Not enough AI credits to make an image.',
        );
      }
      await this.quota.assertCanStore(input.workspaceId, 1);
    }

    // The logo goes first, as input_image_0. One that will not load is
    // skipped and reported, never a failure: the graphic is still wanted.
    const logo = logoUrl ? await this.loadLogo(logoUrl) : null;
    const logoMissing = wantsLogo && !logo;
    const references = [
      ...(logo ? [logo] : []),
      ...(await this.loadReferences(urls)),
    ];
    const plan = await this.plan(input, prompt, references.length, {
      kit,
      overlay,
      logo: Boolean(logo),
      variation: slot?.variation,
    });
    const aspect = plan.aspect;
    const size = IMAGE_SIZES[aspect];
    const picked = chooseModel(input.quality, plan.model, input.style);
    const model = slot
      ? batchModel(input, picked, aspect, references.length, slot)
      : await this.affordableModel(input, picked, aspect, references.length);
    // Every line of the overlay is in the prompt verbatim, whatever the
    // enhancer wrote (or when it did not run).
    const modelPrompt = branded
      ? withOverlayText(plan.prompt, overlay ?? undefined)
      : plan.prompt;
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
          prompt: modelPrompt,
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
    return { image: result, ...(logoMissing ? { logoMissing: true } : {}) };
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
    // Only when dev was the enhancer's guess: 'high' and a branded graphic
    // (text) are worse on klein than not made at all.
    if (picked === 'dev' && !devOnly(input)) {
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
    extra: {
      kit: BrandKitRead | null;
      overlay: OverlayText | null;
      logo: boolean;
      variation?: { index: number; total: number };
    },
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
    const colors = extra.kit?.colors ?? [];
    const brandKit: BrandKitHint | null = colors.length ? { colors } : null;
    return this.enhancer.enhance({
      prompt,
      purpose: input.purpose,
      aspect: input.aspect,
      referenceCount,
      brandKit,
      ...(extra.variation ? { variation: extra.variation } : {}),
      ...(input.style === 'branded'
        ? {
            style: 'branded' as const,
            ...(extra.overlay ? { overlayText: extra.overlay } : {}),
            logoReference: extra.logo,
          }
        : {}),
    });
  }

  /** The workspace's brand colours and logo URL; a read failure is no kit. */
  private async readBrandKit(
    workspaceId: string,
  ): Promise<BrandKitRead | null> {
    try {
      const kit = await this.brandKit.get(workspaceId, undefined);
      return { colors: kit.colors, logoUrl: kit.logo?.url || null };
    } catch {
      return null;
    }
  }

  /** The logo as a reference PNG, or null when it cannot be read. */
  private async loadLogo(url: string): Promise<Buffer | null> {
    try {
      const [png] = await this.loadReferences([url]);
      return png ?? null;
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
