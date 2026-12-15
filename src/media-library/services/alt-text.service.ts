import {
  BadGatewayException,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  HttpException,
  Injectable,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AiTextService } from '../../ai/ai-text.service';
import {
  AI_DAILY_CAP_CODE,
  AiTokenService,
} from '../../ai/services/ai-token.service';
import {
  CLAUDE_IMAGE_TYPES,
  ClaudeTextService,
  isClaudeImageType,
} from '../../ai/claude-text.service';
import {
  ALT_TEXT_SYSTEM_PROMPT,
  ALT_TEXT_USER_PROMPT,
  cleanAltText,
  isCloudinaryImageUrl,
  visionImageUrl,
} from '../lib/vision';
import { imageWork } from '../../media/image-slots';
import { inspectImage, toVisionJpeg } from '../../media/image-tools';
import type { AiTokensExhaustedError, NotAnImageError } from '../dto/contract';
import { MediaItemService } from './media-item.service';
import { StorageObjectService } from './storage-object.service';

const OPERATION = 'generate_alt_text';
const FETCH_TIMEOUT_MS = 15_000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/**
 * The largest R2 ORIGINAL read to be shrunk: an R2 picture arrives full size
 * (no transform URL), and the server makes the small JPEG itself.
 */
const MAX_ORIGINAL_BYTES = 50 * 1024 * 1024;
// Formats Gemini accepts as inline image data.
const VISION_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
  'image/heif',
]);
const GEMINI_FORMATS = 'PNG, JPEG, WebP or HEIC';
// Formats the Claude Messages API accepts as an image block.
const CLAUDE_MIME_TYPES: ReadonlySet<string> = new Set(CLAUDE_IMAGE_TYPES);
const CLAUDE_FORMATS = 'PNG, JPEG, WebP or GIF';

type Image = { mimeType: string; data: string };

function notAnImage(message: string) {
  const body: NotAnImageError = { code: 'NOT_AN_IMAGE', message };
  return new UnprocessableEntityException(body);
}

function tooLarge() {
  return notAnImage('This image is too large to describe.');
}

/**
 * The 402 for a refused description. `limitedBy` tells the month apart from
 * the daily cap, which the client words differently ("come back tomorrow" is
 * not "upgrade"); the day's own message says when it starts over.
 */
function tokensExhausted(
  limitedBy: 'monthly' | 'daily' = 'monthly',
  dailyMessage?: string,
) {
  const body: AiTokensExhaustedError = {
    code: 'AI_TOKENS_EXHAUSTED',
    message:
      limitedBy === 'daily' && dailyMessage
        ? dailyMessage
        : 'Your workspace is out of AI tokens.',
    limitedBy,
  };
  return new HttpException(body, 402);
}

/** The limit a pre-run refusal from `executeWithTokens` names, by its code. */
function limitOfRefusal(err: HttpException): 'monthly' | 'daily' {
  const body = err.getResponse();
  return typeof body === 'object' &&
    body !== null &&
    (body as { code?: unknown }).code === AI_DAILY_CAP_CODE
    ? 'daily'
    : 'monthly';
}

@Injectable()
export class AltTextService {
  constructor(
    private readonly mediaItems: MediaItemService,
    private readonly storageObjects: StorageObjectService,
    private readonly aiTokens: AiTokenService,
    private readonly aiText: AiTextService,
    private readonly claude: ClaudeTextService,
  ) {}

  /** Writes alt text for a stored image. Never saves it; the caller decides. */
  async generate(
    workspaceId: string,
    userId: string,
    itemId: string,
  ): Promise<{ altText: string }> {
    const item = await this.mediaItems.findOne(workspaceId, itemId);
    if (item.isDeleted) throw new NotFoundException('Media item not found');

    if (
      (item.type !== 'image' && item.type !== 'gif') ||
      !this.storageObjects.isOwnStorageUrl(item.fileUrl)
    ) {
      throw notAnImage(
        'Alt text can only be written for images stored in the Library.',
      );
    }

    return this.metered(workspaceId, userId, `alt text: ${item.name}`, () =>
      this.describe(item.fileUrl),
    );
  }

  /**
   * Writes alt text for a photo on a DRAFT, by its URL — the composer's
   * "Write it for me". A draft photo need not be a Library item, so this
   * takes the URL, and refuses any URL that is not our own storage: we fetch
   * it server-side, and a free-form URL would be a request to any host.
   *
   * The same model as the Library (`describe`). Never saves:
   * the editor puts the text in its field and the person keeps or edits it.
   */
  async generateForUrl(
    workspaceId: string,
    userId: string,
    url: string,
  ): Promise<{ altText: string }> {
    if (!this.storageObjects.isOwnStorageUrl(url)) {
      throw notAnImage(
        'Alt text can only be written for photos uploaded to Schedura.',
      );
    }
    return this.metered(workspaceId, userId, 'alt text: draft photo', () =>
      this.describe(url),
    );
  }

  /**
   * One model for alt text everywhere, so the Library and the composer write
   * the same kind of description for the same photo: Claude Sonnet when
   * ANTHROPIC_API_KEY is set (vision, where quality matters), Gemini
   * otherwise.
   */
  private describe(fileUrl: string): Promise<string> {
    return this.claude.isReady()
      ? this.describeWithClaude(fileUrl)
      : this.describeWithGemini(fileUrl);
  }

  private async describeWithGemini(fileUrl: string): Promise<string> {
    const image = await this.loadForVision(
      fileUrl,
      VISION_MIME_TYPES,
      GEMINI_FORMATS,
    );
    return this.aiText.describeImage(
      ALT_TEXT_SYSTEM_PROMPT,
      ALT_TEXT_USER_PROMPT,
      image,
      { maxTokens: 120 },
    );
  }

  private async describeWithClaude(fileUrl: string): Promise<string> {
    const image = await this.loadForVision(
      fileUrl,
      CLAUDE_MIME_TYPES,
      CLAUDE_FORMATS,
    );
    if (!isClaudeImageType(image.mimeType)) {
      throw notAnImage(
        `Alt text can only be written for ${CLAUDE_FORMATS} images.`,
      );
    }
    // Room for the model's own thinking, which counts against max_tokens.
    return this.claude.describeImage(
      ALT_TEXT_SYSTEM_PROMPT,
      ALT_TEXT_USER_PROMPT,
      { mimeType: image.mimeType, data: image.data },
      { maxTokens: 2048 },
    );
  }

  /** One metered description: 402 when out of tokens, nothing charged on failure. */
  private async metered(
    workspaceId: string,
    userId: string,
    summary: string,
    describe: () => Promise<string>,
  ): Promise<{ altText: string }> {
    const check = await this.aiTokens.checkTokens(workspaceId, OPERATION);
    if (!check.hasAccess) {
      throw tokensExhausted(
        check.limitedBy === 'daily' ? 'daily' : 'monthly',
        check.message,
      );
    }

    // The balance can change between the pre-check and executeWithTokens' own
    // re-check, which then throws 403/400. Only those pre-run throws map to 402.
    let started = false;
    try {
      const { result } = await this.aiTokens.executeWithTokens(
        workspaceId,
        userId,
        OPERATION,
        undefined,
        summary,
        async () => {
          started = true;
          const raw = await describe();
          const altText = cleanAltText(raw);
          if (!altText) {
            throw new BadGatewayException(
              'The AI returned no usable description. Please try again.',
            );
          }
          return { result: altText, outputLength: altText.length };
        },
      );
      return { altText: result };
    } catch (err) {
      if (
        !started &&
        (err instanceof ForbiddenException ||
          err instanceof BadRequestException)
      ) {
        throw tokensExhausted(limitOfRefusal(err), err.message);
      }
      throw err;
    }
  }

  /**
   * The picture as the model gets it: a legacy Cloudinary picture through
   * its `f_jpg,w_1024,c_limit` transform; any other (an R2 picture) fetched
   * whole and shrunk here to the same 1024 JPEG, so the payload and the token
   * price (`ai-token.service.ts`) stay what they were.
   */
  private loadForVision(
    fileUrl: string,
    allowed: ReadonlySet<string>,
    formats: string,
  ): Promise<Image> {
    return isCloudinaryImageUrl(fileUrl)
      ? this.fetchImage(visionImageUrl(fileUrl), allowed, formats)
      : // The original (up to 50 MB) and its decode hold an image slot.
        imageWork.run(() => this.fetchAndShrink(fileUrl));
  }

  private async fetchAndShrink(url: string): Promise<Image> {
    const controller = new AbortController();
    const res = await fetch(url, {
      signal: AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(FETCH_TIMEOUT_MS),
      ]),
      redirect: 'error',
    });
    if (!res.ok) {
      throw notAnImage('The image could not be read from the Library.');
    }
    const declaredHeader = res.headers.get('content-length');
    const declared = declaredHeader === null ? NaN : Number(declaredHeader);
    if (Number.isFinite(declared) && declared > MAX_ORIGINAL_BYTES) {
      controller.abort();
      throw tooLarge();
    }
    const bytes = await this.readCapped(res, controller, MAX_ORIGINAL_BYTES);
    // The bytes decide, not the bucket's content-type: an SVG is refused.
    try {
      await inspectImage(bytes);
    } catch {
      throw notAnImage('Alt text can only be written for pictures.');
    }
    let small: Buffer;
    try {
      small = await toVisionJpeg(bytes);
    } catch {
      throw notAnImage('This picture could not be read to describe it.');
    }
    return { mimeType: 'image/jpeg', data: small.toString('base64') };
  }

  private async fetchImage(
    url: string,
    allowed: ReadonlySet<string>,
    formats: string,
  ): Promise<Image> {
    const controller = new AbortController();
    const res = await fetch(url, {
      signal: AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(FETCH_TIMEOUT_MS),
      ]),
      // Own-storage URLs must not bounce us to another host.
      redirect: 'error',
    });
    if (!res.ok) {
      throw notAnImage('The image could not be read from the Library.');
    }
    const mimeType = (res.headers.get('content-type') ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (!allowed.has(mimeType)) {
      throw notAnImage(`Alt text can only be written for ${formats} images.`);
    }
    // A missing or invalid content-length is unknown, not 0; the streaming
    // cap below applies either way.
    const declaredHeader = res.headers.get('content-length');
    const declared = declaredHeader === null ? NaN : Number(declaredHeader);
    if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
      controller.abort();
      throw tooLarge();
    }
    const bytes = await this.readCapped(res, controller);
    return { mimeType, data: bytes.toString('base64') };
  }

  /** Reads the body chunk by chunk, aborting as soon as the cap is exceeded. */
  private async readCapped(
    res: Response,
    controller: AbortController,
    cap = MAX_IMAGE_BYTES,
  ): Promise<Buffer> {
    if (!res.body)
      throw notAnImage('The image could not be read from the Library.');
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        controller.abort();
        await reader.cancel().catch(() => undefined);
        throw tooLarge();
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }
}
