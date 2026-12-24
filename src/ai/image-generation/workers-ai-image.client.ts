import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FormData, fetch as undiciFetch } from 'undici';
import { IMAGE_MODELS, type ImageModelKey } from './image-generation.constants';

/** How long one Workers AI image call may take before we give up. */
export const WORKERS_AI_TIMEOUT_MS = 90_000;

const API_BASE = 'https://api.cloudflare.com/client/v4/accounts';

/**
 * Why an image call failed, in words a user can be shown. The provider's own
 * text is never passed through: it can name our account or limits.
 */
export type ImageProviderFailure =
  | 'content_policy'
  | 'busy'
  | 'timeout'
  | 'rejected'
  | 'unavailable';

const FAILURE_MESSAGES: Record<ImageProviderFailure, string> = {
  content_policy:
    "That image can't be made: the request was refused by the image model's safety filter. Try describing it differently.",
  busy: 'The image service is busy right now. Try again in a minute.',
  timeout: 'The image took too long to make. Try again in a moment.',
  rejected:
    "The image service couldn't use that request. Try a simpler description.",
  unavailable:
    'The image service is unavailable right now. Try again in a moment.',
};

export class ImageProviderError extends Error {
  constructor(
    readonly reason: ImageProviderFailure,
    /** For our logs only: status and provider code, never the token. */
    readonly detail: string,
  ) {
    super(FAILURE_MESSAGES[reason]);
    this.name = 'ImageProviderError';
  }
}

export interface WorkersAiImageRequest {
  model: ImageModelKey;
  /** The model prompt: prose, or a JSON structured prompt as a string. */
  prompt: string;
  width: number;
  height: number;
  /** PNG bytes, each already under 512x512. Sent as input_image_0..3. */
  references?: Buffer[];
}

/** Cloudflare's envelope; `image` may sit on `result` (REST) or the top. */
interface WorkersAiResponse {
  success?: boolean;
  result?: { image?: unknown } | null;
  image?: unknown;
  errors?: Array<{ code?: number; message?: string }>;
}

/** Words a safety refusal comes back with (Workers AI documents no code). */
const CONTENT_POLICY_RE =
  /nsfw|content[ _-]?(policy|moderation|filter)|safety|unsafe|flagged|inappropriate|moderat|prohibited|not allowed to generate/i;

/**
 * Cloudflare Workers AI, REST, for the FLUX.2 image models.
 *
 * Every FLUX.2 call is multipart/form-data, even prompt-only ("Like FLUX.2
 * [dev], this image model uses multipart form data inputs, even if you just
 * have a prompt"). The answer is JSON carrying the picture as base64.
 *
 * Config: CLOUDFLARE_AI_API_TOKEN, and CLOUDFLARE_ACCOUNT_ID (falling back
 * to CLOUDFLARE_R2_ACCOUNT_ID, the same account). Unset = not configured:
 * callers check `isConfigured()` and say so instead of calling.
 */
@Injectable()
export class WorkersAiImageClient {
  private readonly logger = new Logger(WorkersAiImageClient.name);
  private readonly token: string;
  private readonly accountId: string;

  constructor(config: ConfigService) {
    this.token =
      config.get<string>('CLOUDFLARE_AI_API_TOKEN', '')?.trim() ?? '';
    this.accountId =
      config.get<string>('CLOUDFLARE_ACCOUNT_ID', '')?.trim() ||
      config.get<string>('CLOUDFLARE_R2_ACCOUNT_ID', '')?.trim() ||
      '';
    if (!this.isConfigured()) {
      this.logger.warn(
        'CLOUDFLARE_AI_API_TOKEN / CLOUDFLARE_ACCOUNT_ID not set - image generation is off',
      );
    }
  }

  isConfigured(): boolean {
    return Boolean(this.token && this.accountId);
  }

  /** The multipart body for one request. Exposed for the spec. */
  buildForm(req: WorkersAiImageRequest): FormData {
    const form = new FormData();
    form.append('prompt', req.prompt);
    form.append('width', String(req.width));
    form.append('height', String(req.height));
    const steps = IMAGE_MODELS[req.model].steps;
    if (steps !== null) form.append('steps', String(steps));
    (req.references ?? []).forEach((png, i) => {
      form.append(
        `input_image_${i}`,
        new Blob([new Uint8Array(png)], { type: 'image/png' }),
        `reference-${i}.png`,
      );
    });
    return form;
  }

  /** One picture, as bytes. Throws ImageProviderError with a user message. */
  async generate(req: WorkersAiImageRequest): Promise<Buffer> {
    if (!this.isConfigured()) {
      throw new ImageProviderError('unavailable', 'not configured');
    }
    const url = `${API_BASE}/${encodeURIComponent(this.accountId)}/ai/run/${IMAGE_MODELS[req.model].id}`;
    let res: Awaited<ReturnType<typeof undiciFetch>>;
    try {
      res = await undiciFetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}` },
        body: this.buildForm(req),
        signal: AbortSignal.timeout(WORKERS_AI_TIMEOUT_MS),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : 'Error';
      const timedOut = name === 'TimeoutError' || name === 'AbortError';
      throw new ImageProviderError(
        timedOut ? 'timeout' : 'unavailable',
        `network: ${name}`,
      );
    }

    let body: WorkersAiResponse | null = null;
    try {
      body = (await res.json()) as WorkersAiResponse;
    } catch {
      body = null;
    }

    const image = body?.result?.image ?? body?.image;
    if (res.ok && body?.success !== false && typeof image === 'string') {
      const buffer = Buffer.from(image, 'base64');
      if (buffer.length > 0) return buffer;
      throw new ImageProviderError('unavailable', 'empty image');
    }
    throw this.failure(res.status, body);
  }

  /** Maps a refused call to a reason, logging status + code (no prompt, no token). */
  private failure(
    status: number,
    body: WorkersAiResponse | null,
  ): ImageProviderError {
    const first = body?.errors?.[0];
    const code = first?.code;
    const message = first?.message ?? '';
    const detail = `HTTP ${status}${code !== undefined ? ` code ${code}` : ''}`;
    this.logger.warn(`Workers AI image call failed: ${detail}`);

    if (CONTENT_POLICY_RE.test(message)) {
      return new ImageProviderError('content_policy', detail);
    }
    // 3007 Timeout / 3008 Aborted (HTTP 408).
    if (status === 408 || code === 3007 || code === 3008) {
      return new ImageProviderError('timeout', detail);
    }
    // 3040 Out of capacity / 3036 Account limited (HTTP 429).
    if (status === 429 || code === 3040 || code === 3036) {
      return new ImageProviderError('busy', detail);
    }
    if (status === 400 || status === 413 || status === 422) {
      return new ImageProviderError('rejected', detail);
    }
    return new ImageProviderError('unavailable', detail);
  }
}
