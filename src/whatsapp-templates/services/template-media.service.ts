import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import { mediaItems } from '../../drizzle/schema/media-library.schema';
import {
  CloudflareR2Service,
  type PresignedUploadResult,
} from '../../media/cloudflare-r2.service';
import type { PresignTemplateMediaDto } from '../dto/presign-template-media.dto';
import { formatBytes } from '../lib/format-bytes';
import { REFUSED_HINT } from '../lib/whatsapp-template-rules-checklist';
import type { MediaRef } from '../types/template-spec.types';
import { templateError, validationFailed } from '../whatsapp-template-errors';
import { MEDIA, type MediaFormat } from '../whatsapp-template-limits';

/** Where a sample's bytes come from at submit (spec 5.7, step 1). */
export type ResolvedSample =
  | {
      kind: 'r2';
      key: string;
      name: string;
      mimeType: string;
      sizeBytes: number;
    }
  | {
      kind: 'url';
      url: string;
      name: string;
      /** Null for a Meta URL: the type is read from the download. */
      mimeType: string | null;
      maxBytes: number;
    };

interface SampleFile {
  name: string;
  mimeType: string;
  sizeBytes: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const bareType = (mimeType: string) =>
  mimeType.split(';')[0].trim().toLowerCase();

/** `{TYPE}` in the copy: the file's extension, else the MIME subtype. */
function typeLabel(file: SampleFile): string {
  const dot = file.name.lastIndexOf('.');
  if (dot > 0 && dot < file.name.length - 1) {
    return file.name.slice(dot + 1).toUpperCase();
  }
  const subtype = bareType(file.mimeType).split('/')[1];
  return (subtype || 'unknown').toUpperCase();
}

/**
 * Template header samples (spec 5.7): the presign of a new upload and the
 * checks on every sample the spec names.
 */
@Injectable()
export class TemplateMediaService {
  private readonly logger = new Logger(TemplateMediaService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly r2: CloudflareR2Service,
  ) {}

  // ---- checks ----

  /** Refuses a file whose type or size `MEDIA[format]` does not take. */
  assertAllowed(format: MediaFormat, file: SampleFile): void {
    const rule = MEDIA[format];
    if (
      !(rule.mimeTypes as readonly string[]).includes(bareType(file.mimeType))
    ) {
      throw templateError('MEDIA_TYPE_NOT_ALLOWED', {
        params: { file: file.name, TYPE: typeLabel(file) },
        details: { allowed: [...rule.mimeTypes] },
      });
    }
    if (file.sizeBytes > rule.maxBytes) {
      throw templateError('MEDIA_TOO_LARGE', {
        params: { file: file.name, size: formatBytes(file.sizeBytes) },
        details: { maxBytes: rule.maxBytes },
      });
    }
  }

  /** `POST uploads/presign`: the format's caps first, then the R2 URL. */
  presign(
    workspaceId: string,
    userId: string,
    dto: PresignTemplateMediaDto,
  ): Promise<PresignedUploadResult> {
    this.assertAllowed(dto.format, {
      name: dto.filename,
      mimeType: dto.contentType,
      sizeBytes: dto.sizeBytes,
    });
    return this.r2.createPresignedUpload({
      workspaceId,
      userId,
      kind: 'wa-template-media',
      contentType: dto.contentType,
      sizeBytes: dto.sizeBytes,
      filename: dto.filename,
    });
  }

  /**
   * Re-reads a sample the spec names, from our side, never from the client's
   * claims: the R2 object's HEAD, or the Library row. Anything that is not
   * this workspace's is the same 422 on `path`.
   */
  async resolveSample(
    workspaceId: string,
    format: MediaFormat,
    ref: MediaRef,
    path = 'header.sample',
  ): Promise<ResolvedSample> {
    const refused = () =>
      validationFailed([
        {
          path,
          rule: 'header.sample',
          message: `The file was refused. ${REFUSED_HINT[format]}`,
        },
      ]);

    switch (ref.source) {
      case 'upload': {
        if (
          !this.r2.isOwnPublicUrl(ref.url, 'wa-template-media', workspaceId) ||
          !ref.url.endsWith(`/${ref.r2Key}`) ||
          this.r2.keyFromPublicUrl(ref.url) !== ref.r2Key
        ) {
          throw refused();
        }
        let head: Awaited<ReturnType<CloudflareR2Service['verifyObject']>>;
        try {
          head = await this.r2.verifyObject(ref.r2Key);
        } catch (err) {
          this.logger.warn(
            `Sample HEAD failed (workspace ${workspaceId}): ${(err as Error).message}`,
          );
          throw templateError('HEADER_UPLOAD_FAILED');
        }
        if (!head.exists) throw templateError('HEADER_UPLOAD_FAILED');
        const file: SampleFile = {
          name: ref.name,
          mimeType: head.contentType ?? '',
          sizeBytes: head.contentLength ?? 0,
        };
        this.assertAllowed(format, file);
        return { kind: 'r2', key: ref.r2Key, ...file };
      }
      case 'library': {
        if (!UUID.test(ref.mediaItemId)) throw refused();
        const [row] = await this.db
          .select({
            name: mediaItems.name,
            fileUrl: mediaItems.fileUrl,
            mimeType: mediaItems.mimeType,
            fileSize: mediaItems.fileSize,
          })
          .from(mediaItems)
          .where(
            and(
              eq(mediaItems.id, ref.mediaItemId),
              eq(mediaItems.workspaceId, workspaceId),
              eq(mediaItems.isDeleted, false),
            ),
          )
          .limit(1);
        if (!row) throw refused();
        // A row without a stored type is checked on download, like a Meta URL.
        if (row.mimeType) {
          this.assertAllowed(format, {
            name: row.name,
            mimeType: row.mimeType,
            sizeBytes: row.fileSize ?? 0,
          });
        }
        return {
          kind: 'url',
          url: row.fileUrl,
          name: row.name,
          mimeType: row.mimeType,
          maxBytes: MEDIA[format].maxBytes,
        };
      }
      case 'meta': {
        let parsed: URL;
        try {
          parsed = new URL(ref.url);
        } catch {
          throw refused();
        }
        if (parsed.protocol !== 'https:') throw refused();
        const last = parsed.pathname.split('/').filter(Boolean).pop();
        let name = 'sample';
        if (last) {
          try {
            name = decodeURIComponent(last);
          } catch {
            name = last;
          }
        }
        return {
          kind: 'url',
          url: parsed.href,
          name,
          mimeType: null,
          maxBytes: MEDIA[format].maxBytes,
        };
      }
      default:
        throw refused();
    }
  }
}
