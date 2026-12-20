import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { fetchPublicMedia, MAX_IMAGE_BYTES } from '../common/net/public-fetch';
import { SNIFF_BYTES } from '../media-library/lib/media-allowlist';
import { CloudflareR2Service } from './cloudflare-r2.service';
import { imageWork } from './image-slots';
import { inspectImage, isJpeg, toInstagramJpeg } from './image-tools';

/**
 * Where the JPEG copies Instagram gets are kept. Not under `composer/`: they
 * are no Library item's file, belong to no workspace prefix and are never
 * deleted with one (like a Cloudinary derived asset).
 */
export const INSTAGRAM_JPEG_PREFIX = 'derived/ig-jpeg';

/**
 * Instagram's content publishing takes JPEG only ("JPEG is the only image
 * format supported", IG content publishing guide); a PNG or WebP container
 * fails. Before an Instagram post goes out, every picture that is not a JPEG
 * is converted (sharp, transparency on white) and the copy is stored on R2.
 *
 * The copy's key is the SHA-256 of the source URL, so a retry of the same
 * post (or another post with the same picture) finds and reuses it instead
 * of converting again. Stored URLs never change their bytes (every key is
 * fresh), so the URL is a sound identity. Works the same for a legacy
 * Cloudinary PNG.
 *
 * Done at publish time, not at upload: only Instagram needs it, and every
 * other platform keeps the original file.
 */
@Injectable()
export class InstagramJpegService {
  private readonly logger = new Logger(InstagramJpegService.name);

  constructor(private readonly r2: CloudflareR2Service) {}

  /** A URL Instagram can take: `url` itself for a JPEG, else the JPEG copy's. */
  async ensureJpeg(url: string): Promise<string> {
    const head = await this.readHead(url);
    if (isJpeg(head)) return url;

    const key = `${INSTAGRAM_JPEG_PREFIX}/${createHash('sha256').update(url).digest('hex')}.jpg`;
    const existing = await this.r2.verifyObject(key);
    if (existing.exists) return this.r2.publicUrlOf(key);

    // The full download, the decode and the upload hold an image slot: a
    // ten-picture carousel converts two at a time, not ten buffers at once.
    return imageWork.run(() => this.convert(url, key));
  }

  private async convert(url: string, key: string): Promise<string> {
    const original = await this.download(url);
    try {
      // The allowlist first: never decode an SVG or anything else.
      await inspectImage(original);
    } catch {
      throw new Error(
        'Instagram needs a JPEG, and this picture could not be read to convert it',
      );
    }
    let jpeg: Buffer;
    try {
      jpeg = await toInstagramJpeg(original);
    } catch (error) {
      throw new Error(
        `Instagram needs a JPEG, and this picture could not be converted: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const stored = await this.r2.putObject(key, jpeg, 'image/jpeg');
    this.logger.log(
      `Converted a picture to JPEG for Instagram (${original.length} → ${jpeg.length} bytes): ${key}`,
    );
    return stored.publicUrl;
  }

  /** The first bytes, enough to tell a JPEG; a Range request when honoured. Also read by TemplateImageService. */
  async readHead(url: string): Promise<Buffer> {
    const res = await fetchPublicMedia(url, {
      headers: { Range: `bytes=0-${SNIFF_BYTES - 1}` },
      maxBytes: MAX_IMAGE_BYTES,
    });
    this.assertOk(res);
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = res.body?.getReader();
    if (!reader) return Buffer.alloc(0);
    while (total < SNIFF_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    await reader.cancel().catch(() => undefined);
    return Buffer.concat(chunks).subarray(0, SNIFF_BYTES);
  }

  private async download(url: string): Promise<Buffer> {
    const res = await fetchPublicMedia(url, { maxBytes: MAX_IMAGE_BYTES });
    this.assertOk(res);
    return Buffer.from(await res.arrayBuffer());
  }

  private assertOk(res: Response): void {
    if (!res.ok) {
      throw new Error(
        `Instagram needs a JPEG, and the picture could not be downloaded to check it (HTTP ${res.status})`,
      );
    }
  }
}
