import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import { mediaItems } from '../../drizzle/schema/media-library.schema';
import { whatsappWabaStates } from '../../drizzle/schema/whatsapp-template-records.schema';
import {
  fetchPublicMedia,
  UnsafeMediaUrlError,
} from '../../common/net/public-fetch';
import { MetaGraphError } from '../../channels/services/meta-graph';
import {
  CloudflareR2Service,
  type PresignedUploadResult,
} from '../../media/cloudflare-r2.service';
import type { PresignTemplateMediaDto } from '../dto/presign-template-media.dto';
import { formatBytes } from '../lib/format-bytes';
import { REFUSED_HINT } from '../lib/whatsapp-template-rules-checklist';
import { TemplateGraphClient } from '../meta/template-graph.client';
import type { MediaHandles } from '../spec/whatsapp-template-spec';
import type { MediaRef, TemplateSpec } from '../types/template-spec.types';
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
      /**
       * A Meta URL: downloaded only from `META_MEDIA_HOSTS`, on the first
       * URL and on every redirect hop.
       */
      metaHostsOnly: boolean;
    };

interface SampleFile {
  name: string;
  mimeType: string;
  sizeBytes: number;
}

/** One media sample of a spec, where it sits and what it must be. */
export interface SampleSlot {
  path: string;
  format: MediaFormat;
  ref: MediaRef | null;
  /** `header`, or the card index. */
  slot: 'header' | number;
}

/** Every media sample of a spec, resolved (`resolveSamples`). */
export type ResolvedSamples = { slot: SampleSlot; sample: ResolvedSample }[];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A sample download gets this long; Meta's own upload has 120 s. */
const DOWNLOAD_TIMEOUT_MS = 60_000;

/**
 * The only hosts a `meta` sample is downloaded from: Meta's media CDNs. The
 * URL is the client's, so without this list our server would fetch any public
 * URL for it. A host matches when it IS an entry or ends with `.` + an entry.
 * Meta answers template header examples on `scontent.whatsapp.net` (the GET
 * fixtures); the rest are Meta's other media hosts.
 */
export const META_MEDIA_HOSTS = [
  'whatsapp.net',
  'fbcdn.net',
  'cdninstagram.com',
  'lookaside.fbsbx.com',
] as const;

/** True when `host` (a `URL.hostname`) is one of `META_MEDIA_HOSTS`. */
export function isMetaMediaHost(host: string): boolean {
  const h = host.toLowerCase();
  return META_MEDIA_HOSTS.some((d) => h === d || h.endsWith(`.${d}`));
}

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
 * Template header samples (spec 5.7): the presign of a new upload, the
 * checks on every sample the spec names, and (at submit/edit) the Resumable
 * Upload that turns each sample into a Meta handle. Handles are never stored.
 */
@Injectable()
export class TemplateMediaService {
  private readonly logger = new Logger(TemplateMediaService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly r2: CloudflareR2Service,
    private readonly graph: TemplateGraphClient,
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
      // R2 rejects parameters (`image/jpeg; x=y`) with a 400 outside §5.0.
      contentType: bareType(dto.contentType),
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
    const refused = () => this.refusedSample(format, path);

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
          metaHostsOnly: false,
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
        if (!isMetaMediaHost(parsed.hostname)) throw refused();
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
          metaHostsOnly: true,
        };
      }
      default:
        throw refused();
    }
  }

  // ---- Resumable Upload ----

  /**
   * Every media sample of `spec` (header, then each card in order), checked
   * and resolved without calling Meta: a media header or card with no sample
   * is 422 VALIDATION_FAILED on its path, and each sample passes
   * `resolveSample`. Submit runs this before it claims the row, so a missing
   * or foreign sample never costs a Meta call; it passes the result to
   * `uploadSamples`, so each sample is resolved once per submit or edit.
   */
  async resolveSamples(
    workspaceId: string,
    spec: TemplateSpec,
  ): Promise<ResolvedSamples> {
    const resolved: ResolvedSamples = [];
    for (const slot of this.sampleSlots(spec)) {
      if (!slot.ref) {
        throw validationFailed([
          {
            path: slot.path,
            rule: slot.slot === 'header' ? 'header.sample' : 'cards.media',
            message:
              slot.slot === 'header'
                ? `Add a sample file. ${REFUSED_HINT[slot.format]}`
                : `Card ${slot.slot + 1} has none yet.`,
          },
        ]);
      }
      resolved.push({
        slot,
        sample: await this.resolveSample(
          workspaceId,
          slot.format,
          slot.ref,
          slot.path,
        ),
      });
    }
    return resolved;
  }

  /**
   * One handle per media sample (header, then each card in order), by
   * Resumable Upload. Every sample is checked before the first Meta call; the
   * uploads run one after another (Meta rate-limits per app). Any failure that
   * is not one of our own 422s is `502 HEADER_UPLOAD_FAILED`.
   *
   * `resolved` is `resolveSamples(workspaceId, spec)` already run by the
   * caller; without it the samples are resolved here.
   */
  async uploadSamples(i: {
    workspaceId: string;
    wabaId: string;
    accessToken: string;
    spec: TemplateSpec;
    resolved?: ResolvedSamples;
  }): Promise<MediaHandles> {
    const resolved =
      i.resolved ?? (await this.resolveSamples(i.workspaceId, i.spec));
    if (resolved.length === 0) return {};

    const appId = await this.tokenAppId(i.workspaceId, i.wabaId, i.accessToken);

    const handles: MediaHandles = {};
    for (const { slot, sample } of resolved) {
      const file = await this.bytesOf(slot.format, sample, slot.path);
      const handle = await this.uploadOne(i, appId, file);
      if (slot.slot === 'header') handles.header = handle;
      else (handles.cards ??= [])[slot.slot] = handle;
    }
    return handles;
  }

  /**
   * The app id Resumable Upload sessions hang off: `whatsapp_waba_states.
   * token_app_id`, filled once from `debug_token` (spec 5.7, step 2).
   */
  async tokenAppId(
    workspaceId: string,
    wabaId: string,
    accessToken: string,
  ): Promise<string> {
    const [row] = await this.db
      .select({ tokenAppId: whatsappWabaStates.tokenAppId })
      .from(whatsappWabaStates)
      .where(this.wabaRow(workspaceId, wabaId))
      .limit(1);
    if (row?.tokenAppId) return row.tokenAppId;

    let appId: string;
    try {
      appId = await this.graph.getTokenAppId(accessToken);
    } catch (err) {
      throw this.uploadFailed('Token inspection', workspaceId, wabaId, err);
    }
    await this.db
      .update(whatsappWabaStates)
      .set({ tokenAppId: appId, updatedAt: new Date() })
      .where(this.wabaRow(workspaceId, wabaId));
    return appId;
  }

  private wabaRow(workspaceId: string, wabaId: string) {
    return and(
      eq(whatsappWabaStates.workspaceId, workspaceId),
      eq(whatsappWabaStates.wabaId, wabaId),
    );
  }

  /** The 422 for a sample that is not ours to use, on its `path`. */
  private refusedSample(format: MediaFormat, path: string): HttpException {
    return validationFailed([
      {
        path,
        rule: 'header.sample',
        message: `The file was refused. ${REFUSED_HINT[format]}`,
      },
    ]);
  }

  /** The media samples of a spec, header first, then cards in order. */
  private sampleSlots(spec: TemplateSpec): SampleSlot[] {
    const slots: SampleSlot[] = [];
    const header = spec.header;
    if (
      header &&
      (header.format === 'IMAGE' ||
        header.format === 'VIDEO' ||
        header.format === 'DOCUMENT')
    ) {
      slots.push({
        path: 'header.sample',
        format: header.format,
        ref: header.sample,
        slot: 'header',
      });
    }
    (spec.carousel?.cards ?? []).forEach((card, index) => {
      slots.push({
        path: `carousel.cards.${index}.header.sample`,
        format: card.header.format,
        ref: card.header.sample,
        slot: index,
      });
    });
    return slots;
  }

  /**
   * The sample's bytes, capped at its format's size. A Meta URL that
   * redirects off Meta's media hosts is the same 422 as one that starts off
   * them, and the off-list hop is never requested.
   */
  private async bytesOf(
    format: MediaFormat,
    sample: ResolvedSample,
    path: string,
  ): Promise<{ name: string; type: string; bytes: Buffer }> {
    if (sample.kind === 'r2') {
      let bytes: Buffer | null;
      try {
        bytes = await this.r2.getObject(sample.key, MEDIA[format].maxBytes);
      } catch (err) {
        this.logger.warn(
          `Sample read from R2 failed: ${(err as Error).message}`,
        );
        throw templateError('HEADER_UPLOAD_FAILED');
      }
      if (!bytes || bytes.length === 0) {
        throw templateError('HEADER_UPLOAD_FAILED');
      }
      return { name: sample.name, type: bareType(sample.mimeType), bytes };
    }

    let bytes: Buffer;
    let downloadedType: string;
    try {
      const res = await fetchPublicMedia(sample.url, {
        maxBytes: sample.maxBytes,
        httpsOnly: true,
        ...(sample.metaHostsOnly ? { allowHost: isMetaMediaHost } : {}),
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`sample download answered ${res.status}`);
      }
      bytes = Buffer.from(await res.arrayBuffer());
      downloadedType = res.headers.get('content-type') ?? '';
    } catch (err) {
      this.logger.warn(`Sample download failed: ${(err as Error).message}`);
      if (
        sample.metaHostsOnly &&
        err instanceof UnsafeMediaUrlError &&
        err.reason === 'unsafe'
      ) {
        throw this.refusedSample(format, path);
      }
      if (err instanceof UnsafeMediaUrlError && err.reason === 'too_large') {
        // The body passed the cap while it downloaded: that is the file's
        // size, not a failed upload. The real size is never read.
        throw templateError('MEDIA_TOO_LARGE', {
          params: {
            file: sample.name,
            size: `over ${formatBytes(sample.maxBytes)}`,
          },
          details: { maxBytes: sample.maxBytes },
        });
      }
      throw templateError('HEADER_UPLOAD_FAILED');
    }
    if (bytes.length === 0) throw templateError('HEADER_UPLOAD_FAILED');
    // What actually came down beats what a Library row says it is; the row's
    // type is only the fallback when the server named none. Checked either way.
    const type = bareType(downloadedType) || bareType(sample.mimeType ?? '');
    this.assertAllowed(format, {
      name: sample.name,
      mimeType: type,
      sizeBytes: bytes.length,
    });
    return { name: sample.name, type, bytes };
  }

  /** Session, then bytes (spec 5.7, steps 3–4). A session failure forgets the app id. */
  private async uploadOne(
    i: { workspaceId: string; wabaId: string; accessToken: string },
    appId: string,
    file: { name: string; type: string; bytes: Buffer },
  ): Promise<string> {
    let session: string;
    try {
      session = await this.graph.createUploadSession(i.accessToken, appId, {
        name: file.name,
        length: file.bytes.length,
        type: file.type,
      });
    } catch (err) {
      // The stored app may be the wrong one (a token swapped for another
      // app's): the next submit reads it again.
      try {
        await this.db
          .update(whatsappWabaStates)
          .set({ tokenAppId: null, updatedAt: new Date() })
          .where(this.wabaRow(i.workspaceId, i.wabaId));
      } catch (clearErr) {
        this.logger.warn(
          `Could not forget token_app_id: ${(clearErr as Error).message}`,
        );
      }
      throw this.uploadFailed('Upload session', i.workspaceId, i.wabaId, err);
    }
    try {
      return await this.graph.uploadBytes(i.accessToken, session, file.bytes);
    } catch (err) {
      throw this.uploadFailed('Upload', i.workspaceId, i.wabaId, err);
    }
  }

  private uploadFailed(
    step: string,
    workspaceId: string,
    wabaId: string,
    err: unknown,
  ): HttpException {
    const message = err instanceof Error ? err.message : String(err);
    this.logger.warn(
      `${step} failed (workspace ${workspaceId}, WABA ${wabaId}): ${message}`,
    );
    const metaMessage = err instanceof MetaGraphError ? err.message : undefined;
    return templateError(
      'HEADER_UPLOAD_FAILED',
      metaMessage ? { details: { metaMessage } } : {},
    );
  }
}
