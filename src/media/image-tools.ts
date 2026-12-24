import {
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type SharpModule from 'sharp';
import { imageWork } from './image-slots';
import { SNIFF_BYTES, sniffMedia } from '../media-library/lib/media-allowlist';

/**
 * The image work Cloudinary used to do for us, done with sharp: read an
 * upload's real size, turn a picture into the JPEG Instagram requires, and
 * shrink one for a vision model.
 *
 * sharp is a native module, loaded on FIRST USE, never at import: web and
 * worker both import this file, and a native binary that fails to load (a
 * wrong libc, a missing prebuilt) must fail one image operation with a 503,
 * not crash both services at boot.
 *
 * Configured for a small Railway container: one libvips thread and no
 * operation cache, so two images in flight never hold more than their own
 * pixels, and a decode is refused past `SHARP_PIXEL_LIMIT`.
 */
type Sharp = typeof SharpModule;

let loadedSharp: Sharp | undefined;

/** sharp, loaded and configured once; 503 when the native module will not load. */
function sharp(): Sharp {
  if (loadedSharp) return loadedSharp;
  let mod: Sharp;
  try {
    // A require inside the function, so importing this file never loads it.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require('sharp') as Sharp;
  } catch (error) {
    throw new ServiceUnavailableException(
      `Image processing is unavailable on this server: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  mod.concurrency(1);
  mod.cache(false);
  loadedSharp = mod;
  return mod;
}

/**
 * The most pixels any decode here takes: 100 MP, far above a 48 MP phone
 * photo and the 25-50 MP Cloudinary itself accepted. sharp's own default is
 * 268 MP, a 1 GB RGBA frame, which a small container cannot hold.
 */
export const SHARP_PIXEL_LIMIT = 100_000_000;

/** Instagram's image limit: "Maximum file size: 8 MB" (IG User Media). */
export const IG_MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** Instagram scales anything wider down to 1440 px (IG User Media). */
const IG_MAX_WIDTH = 1440;

/** The long edge a vision model gets, as Cloudinary's `w_1024,c_limit` gave. */
export const VISION_LONG_EDGE = 1024;

/** HEIC/HEIF the prebuilt libvips cannot decode (no HEVC), kept on signature. */
const UNDECODABLE_IMAGE_MIME = new Set(['image/heic', 'image/heif']);

export interface ImageInfo {
  /** From the bytes, never from a client's claim. */
  mime: string;
  ext: string;
  width: number | null;
  height: number | null;
}

interface PixelOptions {
  pixelLimit?: number;
}

/**
 * What a stored picture really is: its type from its magic number and its
 * size from its header. Refuses (415) anything that is not an allowed image,
 * or whose bytes do not decode as the image they claim to be.
 *
 * The allowlist goes FIRST: sharp would happily read an SVG, which carries
 * script and is the one image format the Library refuses.
 */
export function inspectImage(buffer: Buffer): Promise<ImageInfo> {
  return imageWork.run(() => readImageInfo(buffer));
}

async function readImageInfo(buffer: Buffer): Promise<ImageInfo> {
  const found = sniffMedia(buffer.subarray(0, SNIFF_BYTES));
  if (!found || found.kind !== 'image') {
    throw new UnsupportedMediaTypeException(
      'This file is not a picture. Allowed: JPEG, PNG, GIF, WebP, HEIC, AVIF.',
    );
  }
  const load = sharp();
  try {
    // metadata() reads the header without decoding, so no pixel cap applies
    // here: a big photo is still sized. Every DECODE below is capped.
    const meta = await load(buffer, { limitInputPixels: false }).metadata();
    // An animated GIF/WebP reports one frame's height as `pageHeight`.
    const storedWidth = meta.width ?? null;
    const storedHeight = meta.pageHeight ?? meta.height ?? null;
    // EXIF orientations 5-8 are a quarter turn: the picture people SEE is
    // the stored one on its side, so its width is the stored height. Every
    // platform check (aspect ratio, minimum width) needs the size as shown.
    const quarterTurn = (meta.orientation ?? 1) >= 5;
    return {
      mime: found.mime,
      ext: found.ext,
      width: quarterTurn ? storedHeight : storedWidth,
      height: quarterTurn ? storedWidth : storedHeight,
    };
  } catch {
    if (UNDECODABLE_IMAGE_MIME.has(found.mime)) {
      return { mime: found.mime, ext: found.ext, width: null, height: null };
    }
    throw new UnsupportedMediaTypeException(
      `This ${found.ext.toUpperCase()} file could not be read as a picture.`,
    );
  }
}

/** True when the bytes are a JPEG, by their magic number. */
export function isJpeg(buffer: Buffer): boolean {
  return sniffMedia(buffer.subarray(0, SNIFF_BYTES))?.mime === 'image/jpeg';
}

interface JpegOptions extends PixelOptions {
  maxBytes?: number;
}

/**
 * A picture as the JPEG Instagram's content publishing takes ("JPEG is the
 * only image format supported"). Transparency goes on white: a JPEG has no
 * alpha, and libvips would otherwise flatten it to black. EXIF orientation
 * is applied, since the JPEG keeps no orientation tag.
 *
 * Same pixels when that fits in 8 MB; otherwise scaled to Instagram's own
 * 1440 px width, then lower quality, before giving up.
 */
export function toInstagramJpeg(
  buffer: Buffer,
  options: JpegOptions = {},
): Promise<Buffer> {
  return imageWork.run(() => encodeInstagramJpeg(buffer, options));
}

async function encodeInstagramJpeg(
  buffer: Buffer,
  {
    maxBytes = IG_MAX_IMAGE_BYTES,
    pixelLimit = SHARP_PIXEL_LIMIT,
  }: JpegOptions,
): Promise<Buffer> {
  const attempts: { width?: number; quality: number }[] = [
    { quality: 90 },
    { width: IG_MAX_WIDTH, quality: 85 },
    { width: IG_MAX_WIDTH, quality: 70 },
    { width: 1080, quality: 60 },
    { width: 320, quality: 50 },
  ];
  for (const { width, quality } of attempts) {
    let pipeline = sharp()(buffer, { limitInputPixels: pixelLimit })
      .rotate()
      .flatten({ background: '#ffffff' });
    if (width) {
      pipeline = pipeline.resize({ width, withoutEnlargement: true });
    }
    const out = await pipeline.jpeg({ quality }).toBuffer();
    if (out.length <= maxBytes) return out;
  }
  throw new Error(
    `The picture could not be made into a JPEG under ${maxBytes} bytes`,
  );
}

/**
 * A small JPEG for a vision model: long edge at most 1024, never enlarged.
 * What Cloudinary's `f_jpg,w_1024,c_limit` returned, so the model's token
 * price (`ai-token.service.ts`) holds for an R2 picture too.
 */
export function toVisionJpeg(
  buffer: Buffer,
  { pixelLimit = SHARP_PIXEL_LIMIT }: PixelOptions = {},
): Promise<Buffer> {
  return imageWork.run(() =>
    sharp()(buffer, { limitInputPixels: pixelLimit })
      .rotate()
      .flatten({ background: '#ffffff' })
      .resize({
        width: VISION_LONG_EDGE,
        height: VISION_LONG_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: 85 })
      .toBuffer(),
  );
}

/**
 * A reference picture for an image model: a PNG whose long edge is at most
 * `maxEdge`, never enlarged, EXIF orientation applied. FLUX.2 on Workers AI
 * takes reference images only "smaller than 512x512".
 */
export function toReferencePng(
  buffer: Buffer,
  maxEdge: number,
  { pixelLimit = SHARP_PIXEL_LIMIT }: PixelOptions = {},
): Promise<Buffer> {
  return imageWork.run(() =>
    sharp()(buffer, { limitInputPixels: pixelLimit })
      .rotate()
      .resize({
        width: maxEdge,
        height: maxEdge,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .png()
      .toBuffer(),
  );
}
