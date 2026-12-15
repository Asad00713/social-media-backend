import { randomUUID } from 'crypto';
import {
  BadRequestException,
  Injectable,
  Logger,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import {
  CloudinaryService,
  type UploadResult,
} from '../../media/cloudinary.service';
import { CloudflareR2Service } from '../../media/cloudflare-r2.service';
import { imageWork } from '../../media/image-slots';
import { inspectImage } from '../../media/image-tools';
import {
  fetchPublicMedia,
  UnsafeMediaUrlError,
} from '../../common/net/public-fetch';
import { isStoredDocument, looksLikeDocument } from '../lib/document-file';
import {
  assertAllowedMedia,
  mimeDisagrees,
  SNIFF_BYTES,
  storedFormatDisallowed,
  type SniffedType,
} from '../lib/media-allowlist';
import { DocumentNeedsR2Exception } from '../lib/storage';
import {
  MediaItemService,
  type MediaItemView,
  type StoredUpload,
} from './media-item.service';
import { StorageQuotaService } from './storage-quota.service';
import { cloudinaryUploadFolder } from './storage-object.service';

export interface IngestResult {
  upload: StoredUpload;
  libraryItem: MediaItemView | null;
}

type ResourceType = 'image' | 'video' | 'auto' | 'raw';

/**
 * No `folder` or `publicId`: the server picks every location itself. With
 * `overwrite: false`, a caller-chosen public id that is taken makes
 * Cloudinary return the EXISTING asset, which could be another tenant's.
 */
interface IngestBase {
  workspaceId: string;
  userId: string;
  resourceType?: ResourceType;
  tags?: string[];
  /** The Library folder to file the item into; checked before any upload. */
  categoryId?: string;
}

export interface IngestBufferInput extends IngestBase {
  buffer: Buffer;
  originalName?: string;
  mimeType?: string;
  /** A video's poster frame is stored but never becomes a Library item. */
  purpose?: 'library' | 'thumbnail';
}

export interface IngestRemoteUrlInput extends IngestBase {
  url: string;
}

export interface IngestBase64Input extends IngestBase {
  data: string;
}

const UNTITLED = 'Untitled';

/** The largest video poster `upload/file` takes with `purpose: 'thumbnail'` (M5). */
export const THUMBNAIL_MAX_BYTES = 10 * 1024 * 1024;

/**
 * The most `upload/url` downloads: the 100 MB `upload/file` takes. The
 * server now fetches the link itself (Cloudinary used to), so the cap and the
 * time limit are ours to keep.
 */
export const REMOTE_MEDIA_MAX_BYTES = 100 * 1024 * 1024;

/** How long `upload/url` waits for a link's bytes before giving up. */
export const REMOTE_MEDIA_TIMEOUT_MS = 30_000;

/** A file name without its extension, or 'Untitled'. */
function itemName(fileName: string | undefined): string {
  const name = fileName?.trim() ?? '';
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  return base || UNTITLED;
}

/** The last path segment of a URL, decoded, as an item name. */
function nameFromUrl(url: string): string {
  try {
    const segments = new URL(url).pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    return itemName(last ? decodeURIComponent(last) : undefined);
  } catch {
    return UNTITLED;
  }
}

/** The path of a URL, or the string itself when it does not parse. */
function urlPath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/** The mime type a data URI declares, if any. */
function mimeFromDataUri(data: string): string | undefined {
  return /^data:([^;,]+)[;,]/.exec(data)?.[1];
}

/**
 * A fresh Cloudinary location for a video: `library/<ws>/<uuid>`. Pictures
 * no longer go to Cloudinary at all; R2 picks their keys.
 */
function freshVideoPublicId(workspaceId: string): string {
  return `${cloudinaryUploadFolder(workspaceId)}/${randomUUID()}`;
}

/**
 * Every server-side upload into the Library: refuse early when storage is
 * already full, store the bytes at a location the server picks, then save the
 * Library item (which re-checks under the workspace lock and deletes the
 * upload on 413).
 *
 * The server always holds the bytes now, so every check is made on them
 * BEFORE anything is stored: a document is refused (`DocumentNeedsR2`), and
 * anything that is not allowed media is refused (415).
 *
 * Pictures (and video posters) go to Cloudflare R2, read with sharp for their
 * real size first. Cloudinary is no longer written for a picture: it keeps
 * its legacy files (read + delete) and takes only the videos the server
 * itself receives (a cloud-storage import, a video link), because Cloudinary
 * reports their duration and R2 cannot.
 */
@Injectable()
export class LibraryIngestService {
  private readonly logger = new Logger(LibraryIngestService.name);

  constructor(
    private readonly cloudinary: CloudinaryService,
    private readonly r2: CloudflareR2Service,
    private readonly quota: StorageQuotaService,
    private readonly mediaItems: MediaItemService,
  ) {}

  async ingestBuffer(i: IngestBufferInput): Promise<IngestResult> {
    return this.store(i, itemName(i.originalName));
  }

  /**
   * Downloads a link and stores it like an upload. https only; the target
   * must be on the public internet (checked after DNS and on every redirect,
   * `fetchPublicMedia`); the body is capped and the wait is bounded.
   */
  async ingestRemoteUrl(i: IngestRemoteUrlInput): Promise<IngestResult> {
    this.refuseDocument(i.resourceType, { name: urlPath(i.url) });
    await this.assertFolder(i);
    // Refuse a full workspace before downloading; `store` checks the real size.
    await this.quota.assertCanStore(i.workspaceId, 1);
    // The download and everything done with its bytes hold one of the
    // process's image slots, so a burst of imports queues instead of
    // stacking 100 MB buffers.
    return imageWork.run(async () => {
      const { buffer, contentType } = await this.download(i.url);
      return this.store(
        { ...i, buffer, mimeType: contentType, categoryId: i.categoryId },
        nameFromUrl(i.url),
      );
    });
  }

  async ingestBase64(i: IngestBase64Input): Promise<IngestResult> {
    const comma = i.data.startsWith('data:') ? i.data.indexOf(',') + 1 : 0;
    const buffer = Buffer.from(i.data.slice(comma), 'base64');
    return this.store(
      { ...i, buffer, mimeType: mimeFromDataUri(i.data) },
      UNTITLED,
    );
  }

  /** The checks every path shares, then R2 for a picture, Cloudinary for a video. */
  private async store(
    i: IngestBufferInput,
    name: string,
  ): Promise<IngestResult> {
    const isThumbnail = i.purpose === 'thumbnail';
    // A poster is a small image whatever the client says (M5).
    if (isThumbnail && i.buffer.length > THUMBNAIL_MAX_BYTES) {
      throw new PayloadTooLargeException(
        `A thumbnail must be ${THUMBNAIL_MAX_BYTES / (1024 * 1024)} MB or smaller`,
      );
    }
    this.refuseDocument(i.resourceType, {
      mimeType: i.mimeType,
      name: i.originalName,
      head: i.buffer.subarray(0, 16),
    });
    // And then the allowlist, on the bytes themselves. `refuseDocument`
    // above answers "is this a document" - a DENYLIST, whose default is
    // allow, so an executable or a script renamed `cat.jpg` passed it.
    const found = this.assertMedia(
      i.buffer.subarray(0, SNIFF_BYTES),
      i.mimeType,
    );
    if (isThumbnail && found.kind !== 'image') {
      throw new UnsupportedMediaTypeException('A thumbnail must be a picture.');
    }
    if (found.kind === 'image') {
      return this.storeImage(i, name);
    }
    await this.assertFolder(i);
    await this.quota.assertCanStore(i.workspaceId, i.buffer.length);
    const upload = await this.cloudinary.uploadFromBuffer(i.buffer, {
      publicId: freshVideoPublicId(i.workspaceId),
      resourceType:
        i.resourceType === 'image' ? 'auto' : (i.resourceType ?? 'auto'),
      tags: i.tags ?? [],
    });
    await this.refuseStoredDocument(upload);
    await this.refuseStoredNonMedia(upload);
    return this.save(i, upload, name, i.mimeType);
  }

  /**
   * A picture, onto R2. sharp reads its real size and refuses (415) bytes
   * that carry a picture's signature but do not decode, before anything is
   * stored or any storage is counted.
   */
  private async storeImage(
    i: IngestBufferInput,
    name: string,
  ): Promise<IngestResult> {
    const isThumbnail = i.purpose === 'thumbnail';
    const info = await inspectImage(i.buffer);
    await this.assertFolder(i);
    await this.quota.assertCanStore(i.workspaceId, i.buffer.length);
    const stored = await this.r2.uploadBuffer({
      kind: isThumbnail ? 'composer-thumbnail' : 'composer-image',
      workspaceId: i.workspaceId,
      buffer: i.buffer,
      contentType: info.mime,
    });
    const upload: StoredUpload = {
      storageProvider: 'r2',
      publicId: stored.key,
      url: stored.publicUrl,
      secureUrl: stored.publicUrl,
      format: info.ext,
      resourceType: 'image',
      bytes: i.buffer.length,
      ...(info.width !== null ? { width: info.width } : {}),
      ...(info.height !== null ? { height: info.height } : {}),
    };
    if (isThumbnail) return { upload, libraryItem: null };
    // The type the bytes are, not the client's claim.
    return this.save(i, upload, name, info.mime);
  }

  /** A link's bytes, or a 400/413 that says why it could not be read. */
  private async download(
    url: string,
  ): Promise<{ buffer: Buffer; contentType: string | undefined }> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new BadRequestException('That link is not a valid URL.');
    }
    if (parsed.protocol !== 'https:') {
      throw new BadRequestException('Only https:// links can be imported.');
    }
    try {
      const res = await fetchPublicMedia(url, {
        httpsOnly: true,
        maxBytes: REMOTE_MEDIA_MAX_BYTES,
        signal: AbortSignal.timeout(REMOTE_MEDIA_TIMEOUT_MS),
      });
      if (!res.ok) {
        throw new BadRequestException(
          `That link could not be downloaded (HTTP ${res.status}).`,
        );
      }
      const buffer = Buffer.from(await res.arrayBuffer());
      const contentType =
        res.headers.get('content-type')?.split(';')[0].trim() || undefined;
      return { buffer, contentType };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      if (this.isTooLarge(error)) {
        throw new PayloadTooLargeException(
          `That file is over the ${REMOTE_MEDIA_MAX_BYTES / (1024 * 1024)} MB limit.`,
        );
      }
      // Never echo the resolved address or the network error to the client.
      this.logger.warn(
        `Could not download ${parsed.host}: ${
          error instanceof Error ? error.name : String(error)
        }`,
      );
      throw new BadRequestException('That link could not be downloaded.');
    }
  }

  /** The cap fired, on the declared length or while the body streamed. */
  private isTooLarge(error: unknown): boolean {
    let e: unknown = error;
    for (let depth = 0; e && depth < 3; depth++) {
      if (e instanceof UnsafeMediaUrlError && e.reason === 'too_large') {
        return true;
      }
      e = (e as { cause?: unknown }).cause;
    }
    return false;
  }

  /**
   * Refuses a document before any bytes move. `raw` is Cloudinary's type for
   * a file that is neither a picture nor a video, which is always one.
   */
  private refuseDocument(
    resourceType: ResourceType | undefined,
    hints: Parameters<typeof looksLikeDocument>[0],
  ): void {
    if (resourceType === 'raw' || looksLikeDocument(hints)) {
      throw new DocumentNeedsR2Exception();
    }
  }

  /**
   * Refuses a video Cloudinary stored whose format is not allowed media,
   * deleting the stored copy first. The sniffer lets any ISO-BMFF brand
   * through as MP4; Cloudinary decodes it and reports the real format.
   */
  private async refuseStoredNonMedia(upload: UploadResult): Promise<void> {
    if (!storedFormatDisallowed(upload)) return;
    await this.deleteRefused(upload, 'upload');
    throw new UnsupportedMediaTypeException(
      `A ${upload.format ?? upload.resourceType} file cannot be stored in the Library.`,
    );
  }

  /**
   * Refuses bytes that are not allowed media, and logs a declared type that
   * disagrees with them.
   *
   * The disagreement is logged rather than refused: browsers send
   * `application/octet-stream` for a perfectly good JPEG often enough that
   * refusing on a mismatch would break real uploads. The bytes have already
   * decided; the mismatch is worth seeing because a deliberate one is what an
   * upload attack looks like.
   */
  private assertMedia(
    head: Buffer,
    declaredMime: string | undefined,
  ): SniffedType {
    const found = assertAllowedMedia(head);
    if (mimeDisagrees(declaredMime, found)) {
      this.logger.warn(
        `Upload declared ${declaredMime} but its bytes are ${found.mime}; storing as ${found.mime}`,
      );
    }
    return found;
  }

  /**
   * Refuses a document Cloudinary stored anyway (nothing in the bytes gave
   * it away): its copy is deleted, so no document is left on Cloudinary. An
   * `existing` asset is someone else's and is left alone.
   */
  private async refuseStoredDocument(upload: UploadResult): Promise<void> {
    if (!isStoredDocument(upload)) return;
    await this.deleteRefused(upload, 'document');
    throw new DocumentNeedsR2Exception();
  }

  private async deleteRefused(
    upload: UploadResult,
    what: string,
  ): Promise<void> {
    if (upload.existing) return;
    try {
      await this.cloudinary.delete(upload.publicId, upload.resourceType);
    } catch (error) {
      this.logger.warn(
        `Could not delete refused ${what} ${upload.publicId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** A bad folder fails before any bytes are stored. */
  private async assertFolder(i: IngestBase): Promise<void> {
    if (i.categoryId) {
      await this.mediaItems.assertMediaFolder(i.workspaceId, i.categoryId);
    }
  }

  /**
   * Saves the Library item. Cleanup of a failed save is `createFromUpload`'s
   * job, scoped to its locked insert: a failure after the row committed (a
   * read of the view, say) leaves bytes a row owns, and deleting them here
   * would break that row.
   */
  private async save(
    i: IngestBase,
    upload: StoredUpload,
    name: string,
    mimeType?: string,
  ): Promise<IngestResult> {
    const libraryItem = await this.mediaItems.createFromUpload(
      i.workspaceId,
      i.userId,
      upload,
      { name, mimeType, categoryId: i.categoryId, tags: i.tags },
    );
    return { upload, libraryItem };
  }
}
