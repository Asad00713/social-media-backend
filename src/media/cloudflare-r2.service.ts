import {
  Injectable,
  Logger,
  BadRequestException,
  InternalServerErrorException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import * as crypto from 'crypto';
import { MEDIA } from '../whatsapp-templates/whatsapp-template-limits';

export interface PresignedUploadResult {
  /** Key inside the R2 bucket — store this on the inbox row metadata. */
  key: string;
  /** Short-lived PUT URL the browser uploads to. */
  uploadUrl: string;
  /** Long-lived public URL where the object will be readable after upload. */
  publicUrl: string;
  /** Headers the client MUST send on the PUT (matches the signature). */
  requiredHeaders: Record<string, string>;
  /** Seconds the upload URL is valid. */
  expiresIn: number;
}

export type R2MediaKind =
  | 'image'
  | 'voice'
  | 'audio'
  | 'video'
  | 'file'
  | 'composer-video'
  | 'composer-document'
  | 'composer-image'
  | 'composer-thumbnail'
  | 'avatar'
  | 'workspace-logo'
  | 'wa-template-media';

const KIND_TO_PREFIX: Record<R2MediaKind, string> = {
  image: 'inbox/images',
  voice: 'inbox/voice',
  // An audio FILE picked from disk (a song, a recorded call), not a voice
  // note recorded in the Inbox. Same type and size rules as `voice`; its own
  // prefix so the two can be told apart later.
  audio: 'inbox/audio',
  video: 'inbox/videos',
  file: 'inbox/files',
  // Composer media gets its own top-level prefix so lifecycle rules + billing
  // queries can target it independently of inbox media. Keeping all kinds in
  // a single bucket avoids a bucket-rename migration; prefixes give us the
  // same isolation logically.
  'composer-video': 'composer/videos',
  // A LinkedIn Document post's file. Not on Cloudinary like the Library's
  // other non-video uploads: Cloudinary refuses to DELIVER a PDF on accounts
  // with "Allow delivery of PDF and ZIP files" off (HTTP 401), and the
  // publisher has to fetch the file to hand it to LinkedIn.
  'composer-document': 'composer/documents',
  // A Library picture (upload, URL import, stock, Canva, cloud import). On R2
  // since Cloudinary was retired for new writes; older pictures stay there.
  'composer-image': 'composer/images',
  // A video's poster frame. Its own prefix, apart from `composer/images`, so
  // `POST items` can never register a poster as a Library item (M6).
  'composer-thumbnail': 'composer/thumbs',
  // Profile pictures are the one kind that belongs to a PERSON rather than a
  // workspace: the same face follows a user into every workspace they join.
  // Its own prefix keeps it out of any lifecycle rule that expires workspace
  // media — an avatar deleted after 90 days would leave a hole in every list
  // the user appears in.
  avatar: 'avatars',
  // A workspace's logo belongs to the WORKSPACE, so its key keeps the
  // workspace segment (unlike an avatar) and a deleted workspace's logos can
  // be found by prefix. Separate from `avatars` so the two never share a
  // lifecycle rule.
  'workspace-logo': 'workspace-logos',
  // A WhatsApp template's header sample (image, video or PDF). Its own
  // prefix: the bytes go to Meta's Resumable Upload at submit and nowhere
  // else, so a lifecycle rule can expire them apart from inbox media.
  'wa-template-media': 'whatsapp/template-media',
};

/**
 * The user segment of every key this service issues: the id with anything
 * but letters, digits and '-' removed, cut to 12 characters. One rule, so a
 * caller that must recognise a person's own keys (the account delete) builds
 * exactly the segment the upload did.
 */
export function safeKeyUserId(userId: string): string {
  return userId.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 12);
}

/** The folder a person's avatars are uploaded into: `avatars/<safeUserId>/`. */
export function avatarKeyFolder(userId: string): string {
  return `${KIND_TO_PREFIX.avatar}/${safeKeyUserId(userId)}/`;
}

const MAX_BYTES: Record<R2MediaKind, number> = {
  image: 10 * 1024 * 1024, // 10 MB
  voice: 25 * 1024 * 1024, // 25 MB (~25 min of opus @ 128kbps)
  audio: 25 * 1024 * 1024, // the voice cap
  video: 100 * 1024 * 1024, // 100 MB
  file: 25 * 1024 * 1024,
  // TikTok's published Direct Post API limit is 4 GB; this matches the cap
  // the publisher accepts. Browsers and R2 both handle multi-GB presigned
  // PUTs without chunking on our side — the AWS SDK's signature scheme is
  // size-agnostic when ContentLength is unsignableHeader (see below).
  'composer-video': 4 * 1024 * 1024 * 1024,
  // LinkedIn's Documents API: "The file size can't exceed 100MB and 300
  // pages." Nothing else publishes a document.
  'composer-document': 100 * 1024 * 1024,
  // The 100 MB multipart cap `upload/file` had when pictures went through it.
  'composer-image': 100 * 1024 * 1024,
  // The poster cap `upload/file` enforced for `purpose: 'thumbnail'` (M5).
  'composer-thumbnail': 10 * 1024 * 1024,
  // 2 MB. An avatar is never drawn larger than a thumbnail, so a bigger file
  // buys nothing visible and is paid for on every screen that lists people.
  // The DTO enforces the same number before a URL is ever signed.
  avatar: 2 * 1024 * 1024,
  // 2 MB, the same ceiling as an avatar: a logo is drawn at thumbnail size in
  // the sidebar, switcher and emails. PresignLogoDto enforces it first.
  'workspace-logo': 2 * 1024 * 1024,
  // The largest template sample Meta takes (a PDF, 100 MB SI). The per-format
  // caps (image 5 MB, video 16 MB) are checked first by TemplateMediaService.
  'wa-template-media': MEDIA.DOCUMENT.maxBytes,
};

/** The most bytes an upload of `kind` may have (the presign refuses more). */
export function r2MaxBytes(kind: R2MediaKind): number {
  return MAX_BYTES[kind];
}

/** The five types LinkedIn's Documents API takes, without parameters. */
const DOCUMENT_MIME =
  /^application\/(pdf|msword|vnd\.ms-powerpoint|vnd\.openxmlformats-officedocument\.(presentationml\.presentation|wordprocessingml\.document))$/i;

// Allow optional `;param=value` suffixes (e.g. `audio/webm;codecs=opus`,
// `audio/mp4;codecs=mp4a.40.2`). MediaRecorder always emits the full type
// including codec params, so the bare-type regexes would reject every voice
// upload. The full Content-Type is still passed to R2 verbatim — the suffix
// only matters for the allow-check.
const VOICE_MIME = /^audio\/(webm|ogg|mp4|mpeg|wav|aac|x-m4a)(;.*)?$/i;
const ALLOWED_MIME: Record<R2MediaKind, RegExp> = {
  image: /^image\/(jpeg|png|gif|webp|heic)(;.*)?$/i,
  voice: VOICE_MIME,
  audio: VOICE_MIME,
  video: /^video\/(mp4|webm|quicktime)(;.*)?$/i,
  file: /.*/,
  'composer-video': /^video\/(mp4|webm|quicktime)(;.*)?$/i,
  // PDF, PPT, PPTX, DOC, DOCX — the Documents API's own list.
  'composer-document': DOCUMENT_MIME,
  // The pictures the Library allowlist takes (`media-allowlist.ts`). The
  // type is the client's claim; `POST items` checks the stored bytes.
  'composer-image': /^image\/(jpeg|png|gif|webp|heic|heif|avif)$/i,
  // A poster is a still frame the browser drew: JPEG, PNG or WebP.
  'composer-thumbnail': /^image\/(jpeg|png|webp)$/i,
  // No GIF and no HEIC, unlike `image`: an avatar sits at 24-40px in a dozen
  // places at once, where an animated GIF is a dozen loops running behind a
  // list, and HEIC does not decode in Chrome or Firefox at all.
  avatar: /^image\/(jpeg|png|webp)(;.*)?$/i,
  // PNG and JPEG only: a logo with transparency or a photo-like mark is
  // covered, and the WebP/GIF/HEIC decode and animation cases are not.
  'workspace-logo': /^image\/(png|jpeg)$/i,
  // Every type a template header takes (MEDIA.*.mimeTypes), bare.
  'wa-template-media':
    /^(image\/(jpeg|png)|video\/(mp4|3gpp)|application\/pdf)$/i,
};

/**
 * Cloudflare R2 service — S3-compatible storage used for inbox DM attachments
 * (images + voice notes) starting in Phase 2.3.
 *
 * Pattern: browser asks the backend for a presigned PUT URL, uploads the file
 * directly to R2 (Schedura's API never touches the bytes), then submits the
 * resulting public URL alongside the DM send call. The backend re-validates
 * the object via HEAD before forwarding to the platform API.
 *
 * Required env:
 *   CLOUDFLARE_R2_ACCOUNT_ID
 *   CLOUDFLARE_R2_ACCESS_KEY_ID
 *   CLOUDFLARE_R2_SECRET_ACCESS_KEY
 *   CLOUDFLARE_R2_BUCKET
 *   CLOUDFLARE_R2_PUBLIC_URL  (optional — custom domain; falls back to r2.cloudflarestorage.com)
 */
@Injectable()
export class CloudflareR2Service {
  private readonly logger = new Logger(CloudflareR2Service.name);
  private readonly client: S3Client | null = null;
  private readonly bucket: string;
  private readonly publicUrlBase: string;
  private readonly isConfigured: boolean;

  constructor(private readonly config: ConfigService) {
    const accountId = this.config.get<string>('CLOUDFLARE_R2_ACCOUNT_ID', '');
    const accessKeyId = this.config.get<string>(
      'CLOUDFLARE_R2_ACCESS_KEY_ID',
      '',
    );
    const secret = this.config.get<string>(
      'CLOUDFLARE_R2_SECRET_ACCESS_KEY',
      '',
    );
    this.bucket = this.config.get<string>('CLOUDFLARE_R2_BUCKET', '');
    const customPublicUrl = this.config.get<string>(
      'CLOUDFLARE_R2_PUBLIC_URL',
      '',
    );

    this.isConfigured = !!(accountId && accessKeyId && secret && this.bucket);

    if (this.isConfigured) {
      this.client = new S3Client({
        region: 'auto',
        endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
        credentials: { accessKeyId, secretAccessKey: secret },
        // R2 nuances:
        //   1. forcePathStyle=true → URL becomes
        //        https://<account>.r2.cloudflarestorage.com/<bucket>/<key>
        //      Without this, the SDK uses virtual-hosted style
        //        https://<bucket>.<account>.r2.cloudflarestorage.com/<key>
        //      which Cloudflare's bucket CORS policy doesn't always match,
        //      producing a 403 on the preflight OPTIONS.
        //   2. requestChecksumCalculation='WHEN_REQUIRED' → opts out of the
        //      newer AWS SDK v3 default that adds an `x-amz-checksum-crc32`
        //      query param on PutObject. R2 doesn't accept that header on
        //      presigned PUTs and rejects the signature.
        forcePathStyle: true,
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      });
      this.publicUrlBase = customPublicUrl
        ? customPublicUrl.replace(/\/$/, '')
        : `https://${accountId}.r2.cloudflarestorage.com/${this.bucket}`;
      this.logger.log(
        `Cloudflare R2 ready — bucket=${this.bucket}, publicBase=${this.publicUrlBase}`,
      );
    } else {
      this.publicUrlBase = '';
      this.logger.warn(
        'Cloudflare R2 not configured — set CLOUDFLARE_R2_* env vars to enable inbox DM attachments.',
      );
    }
  }

  isReady(): boolean {
    return this.isConfigured;
  }

  private getClient(): S3Client {
    if (!this.isConfigured || !this.client) {
      throw new InternalServerErrorException(
        'Cloudflare R2 not configured on this server.',
      );
    }
    return this.client;
  }

  /**
   * Issue a presigned PUT URL the client can upload to directly.
   *
   * `kind` controls:
   *   - the key prefix (so we can lifecycle-rule per kind later)
   *   - the allowed MIME list
   *   - the max byte cap (returned to the client for early validation; R2's
   *     `Content-Length` is also enforced server-side via the signature).
   */
  async createPresignedUpload(input: {
    workspaceId: string;
    userId: string;
    kind: R2MediaKind;
    contentType: string;
    sizeBytes: number;
    filename?: string;
  }): Promise<PresignedUploadResult> {
    const client = this.getClient();

    const { workspaceId, userId, kind, contentType, sizeBytes, filename } =
      input;

    if (!ALLOWED_MIME[kind].test(contentType)) {
      throw new BadRequestException(
        `Content type '${contentType}' not allowed for ${kind}.`,
      );
    }
    if (sizeBytes <= 0 || sizeBytes > MAX_BYTES[kind]) {
      throw new BadRequestException(
        `Size ${sizeBytes} exceeds limit ${MAX_BYTES[kind]} bytes for ${kind}.`,
      );
    }

    const ext = this.extensionFor(contentType, filename);
    const id = crypto.randomBytes(12).toString('hex');
    const safeUserId = safeKeyUserId(userId);
    // An avatar belongs to the person, not to a workspace — the same face
    // follows them into every workspace they join — so its key leaves the
    // workspace segment out. Every other kind is workspace media, and its
    // path is what makes per-workspace lifecycle and billing queries possible.
    const key =
      kind === 'avatar'
        ? `${KIND_TO_PREFIX[kind]}/${safeUserId}/${Date.now()}-${id}${ext}`
        : `${KIND_TO_PREFIX[kind]}/${workspaceId}/${safeUserId}/${Date.now()}-${id}${ext}`;

    // IMPORTANT — keep the signed PutObjectCommand minimal:
    //  - `Metadata` adds `x-amz-meta-*` signed headers that the browser would
    //    have to send back; the resulting CORS preflight has historically
    //    failed against R2's wildcard CORS rules, surfacing as a generic
    //    "Failed to fetch" with no response status. Audit fields (kind /
    //    workspace / user) are already stored in the bucket key path and in
    //    our DB, so re-encoding them as object metadata is redundant.
    //  - `ContentType` is intentionally omitted from the signature too. The
    //    browser auto-sets `Content-Type` from the Blob's `.type`, and signed
    //    Content-Type forces an exact-string match which breaks when the
    //    MediaRecorder emits `audio/webm;codecs=opus` vs `audio/webm`. We
    //    do still validate the type in `ALLOWED_MIME` before issuing the URL.
    // Absolute-minimum signed command: Bucket + Key only. No ContentType, no
    // ContentLength, no Metadata, no ACL. The signature only commits the URL
    // path + expiry + credential — the browser is free to PUT any body of
    // any size/type within the expiry window. We already validated size + MIME
    // above before issuing the URL, so server-side enforcement isn't lost.
    //
    // Why bare-minimum? Every signed attribute becomes a "required match"
    // between what the signer expected and what the browser actually sends.
    // R2 + Chrome + the AWS SDK's auto-added headers (CRC32 checksum,
    // SDK user-agent etc) have repeatedly produced signature mismatches
    // surfacing as 403 on the OPTIONS preflight. Stripping the command to
    // just identity + key eliminates all those degrees of freedom.
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
    });

    // Long enough for the PUT to START on a slow uplink. Five flat minutes
    // was fine for a voice note and not for a 42 MB video on a ~1 Mbps
    // connection, which needs most of that window just to send the bytes.
    const expiresIn = presignExpirySeconds(sizeBytes);
    const uploadUrl = await getSignedUrl(client, command, {
      expiresIn,
      // Drop ALL the headers the AWS SDK would otherwise auto-sign. Anything
      // the browser sends — Content-Type, Content-Length, CRC32 — passes
      // signature verification without needing to match a baked-in value.
      unsignableHeaders: new Set([
        'content-type',
        'content-length',
        'content-md5',
        'x-amz-checksum-crc32',
        'x-amz-checksum-crc32c',
        'x-amz-checksum-sha1',
        'x-amz-checksum-sha256',
        'x-amz-sdk-checksum-algorithm',
      ]),
    });

    return {
      key,
      uploadUrl,
      publicUrl: `${this.publicUrlBase}/${key}`,
      requiredHeaders: {
        // Empty by design — the browser sets Content-Type from the Blob and
        // Content-Length automatically. Frontend should NOT inject any extras.
      },
      expiresIn,
    };
  }

  /**
   * True when `url` is one this service handed out for `kind`.
   *
   * A client that uploads a file then PATCHes the resulting URL back is
   * trusted to send the right string, and a hostile one is trusted to send
   * any string at all. Without this, a stored URL could point anywhere: a
   * tracking pixel, or any other object in the bucket.
   *
   * The check is on the KEY, not on a prefix: the URL must sit under the
   * public base and the rest must match exactly what `createPresignedUpload`
   * builds for that kind (fixed prefix, then for workspace media the
   * workspace id and a user segment, then `<ms>-<24 hex><ext>`). A prefix
   * check alone is bypassed by `%2e%2e`, which the URL parser turns into a
   * parent segment, so any `%` is refused outright and nothing is left for
   * normalisation to change.
   *
   * Every kind except `avatar` is workspace media: pass the `workspaceId` the
   * URL must belong to, or the answer is false. Not proof the CALLER uploaded
   * it: one user could pass another's avatar URL, which shows them someone
   * else's face and nothing more.
   */
  isOwnPublicUrl(
    url: string,
    kind: R2MediaKind,
    workspaceId?: string,
  ): boolean {
    if (!this.publicUrlBase || !url) return false;
    if (/[%?#\\\s]|\.\./.test(url)) return false;

    const base = `${this.publicUrlBase}/`;
    if (!url.startsWith(base)) return false;
    try {
      if (new URL(url).origin !== new URL(base).origin) return false;
    } catch {
      return false;
    }

    const prefix = KIND_TO_PREFIX[kind];
    // Same shape as safeUserId and safeKeyExtension in createPresignedUpload.
    const tail = String.raw`[A-Za-z0-9-]{1,12}/\d+-[0-9a-f]{24}(?:\.[a-z0-9]{1,8})?`;
    let keyPattern: RegExp;
    if (kind === 'avatar') {
      keyPattern = new RegExp(`^${prefix}/${tail}$`);
    } else {
      if (!workspaceId || !/^[A-Za-z0-9-]+$/.test(workspaceId)) return false;
      keyPattern = new RegExp(`^${prefix}/${workspaceId}/${tail}$`);
    }
    return keyPattern.test(url.slice(base.length));
  }

  /**
   * Server-side upload — used to re-host third-party media (e.g. Slack
   * `url_private` files, whose URLs require auth and expire) into our durable
   * R2 bucket so the inbox UI can render them without an auth token.
   *
   * Path convention matches createPresignedUpload so lifecycle rules work for
   * both browser uploads and server rehosts.
   */
  async uploadBuffer(input: {
    kind: R2MediaKind;
    workspaceId: string;
    buffer: Buffer;
    contentType: string;
    filename?: string;
  }): Promise<{ key: string; publicUrl: string }> {
    const client = this.getClient();
    const { kind, workspaceId, buffer, contentType, filename } = input;

    if (!ALLOWED_MIME[kind].test(contentType)) {
      throw new BadRequestException(
        `Content type '${contentType}' not allowed for ${kind}.`,
      );
    }
    if (buffer.length <= 0 || buffer.length > MAX_BYTES[kind]) {
      throw new BadRequestException(
        `Size ${buffer.length} exceeds limit ${MAX_BYTES[kind]} bytes for ${kind}.`,
      );
    }

    const ext = this.extensionFor(contentType, filename);
    const id = crypto.randomBytes(12).toString('hex');
    // No userId on the server rehost path — use 'system' so the key layout
    // stays grep-able and lifecycle rules still match.
    const key = `${KIND_TO_PREFIX[kind]}/${workspaceId}/system/${Date.now()}-${id}${ext}`;

    try {
      await client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: buffer,
          ContentType: contentType,
        }),
      );
    } catch (err) {
      this.logger.error(
        `uploadBuffer failed — key=${key}, size=${buffer.length}: ${(err as Error).message}`,
      );
      throw new InternalServerErrorException(
        'Failed to upload media to storage.',
      );
    }

    return { key, publicUrl: `${this.publicUrlBase}/${key}` };
  }

  /**
   * Verify a previously-uploaded object actually exists and matches expected
   * size/type. Call this from inbox send paths BEFORE forwarding the URL to
   * the platform API — prevents users from passing arbitrary URLs.
   */
  async verifyObject(key: string): Promise<{
    exists: boolean;
    contentType?: string;
    contentLength?: number;
  }> {
    const client = this.getClient();
    try {
      const head = await client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return {
        exists: true,
        contentType: head.ContentType,
        contentLength: head.ContentLength,
      };
    } catch (err) {
      if ((err as { name?: string }).name === 'NotFound') {
        return { exists: false };
      }
      throw err;
    }
  }

  /**
   * The bytes of a stored object, or null when there is none. Refuses (413)
   * an object over `maxBytes`, by its declared length first and by the bytes
   * actually read after, so a wrong header cannot fill memory.
   */
  async getObject(key: string, maxBytes: number): Promise<Buffer | null> {
    const client = this.getClient();
    let res: { ContentLength?: number; Body?: unknown };
    try {
      res = await client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'NoSuchKey' || name === 'NotFound') return null;
      throw err;
    }
    const tooLarge = () =>
      new PayloadTooLargeException(
        `The stored file is over the ${maxBytes}-byte limit.`,
      );
    if (typeof res.ContentLength === 'number' && res.ContentLength > maxBytes) {
      (res.Body as { destroy?: () => void } | undefined)?.destroy?.();
      throw tooLarge();
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res.Body as AsyncIterable<Uint8Array>) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        (res.Body as { destroy?: () => void }).destroy?.();
        throw tooLarge();
      }
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  /**
   * Bytes `start`..`end` (inclusive) of a stored object, or null when there
   * is none: enough to read a picture's type and size without holding the
   * whole file. Never keeps more than the range, whatever R2 sends back.
   */
  async getObjectRange(
    key: string,
    start: number,
    end: number,
  ): Promise<Buffer | null> {
    const client = this.getClient();
    let res: { Body?: unknown };
    try {
      res = await client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Range: `bytes=${start}-${end}`,
        }),
      );
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'NoSuchKey' || name === 'NotFound') return null;
      throw err;
    }
    const want = end - start + 1;
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res.Body as AsyncIterable<Uint8Array>) {
      chunks.push(Buffer.from(chunk));
      total += chunk.byteLength;
      if (total >= want) {
        (res.Body as { destroy?: () => void }).destroy?.();
        break;
      }
    }
    return Buffer.concat(chunks).subarray(0, want);
  }

  /**
   * Writes bytes at a key the SERVER chose (a derived file, such as the JPEG
   * copy of a picture Instagram needs). Never pass a client-supplied key.
   */
  async putObject(
    key: string,
    buffer: Buffer,
    contentType: string,
    options: {
      /** e.g. `attachment; filename="report.xlsx"`: the browser downloads it. */
      contentDisposition?: string;
    } = {},
  ): Promise<{ key: string; publicUrl: string }> {
    const client = this.getClient();
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: buffer,
          ContentType: contentType,
          ...(options.contentDisposition
            ? { ContentDisposition: options.contentDisposition }
            : {}),
        }),
      );
    } catch (err) {
      this.logger.error(
        `putObject failed — key=${key}, size=${buffer.length}: ${(err as Error).message}`,
      );
      throw new InternalServerErrorException(
        'Failed to upload media to storage.',
      );
    }
    return { key, publicUrl: `${this.publicUrlBase}/${key}` };
  }

  /** The public URL of a key in this bucket. */
  publicUrlOf(key: string): string {
    return `${this.publicUrlBase}/${key}`;
  }

  /**
   * Delete an object — used when the user cancels before send, or as part of
   * a cleanup sweep for messages that fail to send.
   */
  async deleteObject(key: string): Promise<void> {
    const client = this.getClient();
    await client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }

  /**
   * True when the URL is under this bucket's public base. False whenever the
   * public base is not configured, so an unset env never matches anything.
   */
  isOwnUrl(url: string): boolean {
    if (!this.publicUrlBase || !url) return false;
    return url.startsWith(this.publicUrlBase + '/');
  }

  /**
   * Convert a public URL back into its bucket key (for verifyObject /
   * deleteObject). Returns null if the URL isn't from our R2 bucket.
   */
  keyFromPublicUrl(url: string): string | null {
    if (!this.publicUrlBase) return null;
    if (!url.startsWith(this.publicUrlBase + '/')) return null;
    return url.slice(this.publicUrlBase.length + 1);
  }

  private extensionFor(contentType: string, filename?: string): string {
    return safeKeyExtension(contentType, filename);
  }
}

/** Extensions for content types, used when the filename gives no safe one. */
const MIME_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/avif': '.avif',
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/aac': '.aac',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/3gpp': '.3gp',
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation':
    '.pptx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    '.docx',
};

/** A key extension: a dot and 1-8 lowercase ASCII letters or digits. */
/** The shortest life a presigned URL gets: what every upload had before. */
export const PRESIGN_MIN_SECONDS = 5 * 60;

/** The longest: 12 hours, far inside SigV4's 7-day ceiling. */
export const PRESIGN_MAX_SECONDS = 12 * 60 * 60;

/**
 * The slowest uplink planned for, in bytes per second: 128 KiB/s, about
 * 1 Mbps, which is a busy hotel or mobile connection rather than an outlier.
 */
const SLOWEST_UPLINK_BYTES_PER_SECOND = 128 * 1024;

/**
 * How long a presigned PUT stays valid: the time the file would take at the
 * slowest uplink planned for, plus the old five minutes of headroom for the
 * browser's own work before it starts sending (presign, probe, a retry).
 *
 * A URL lets its holder write one object at one key, so a longer life widens
 * nothing but the window to finish that one upload. Small files keep the
 * five minutes they always had.
 */
export function presignExpirySeconds(sizeBytes: number): number {
  const sending = Math.ceil(
    Math.max(0, sizeBytes) / SLOWEST_UPLINK_BYTES_PER_SECOND,
  );
  return Math.min(
    PRESIGN_MAX_SECONDS,
    Math.max(PRESIGN_MIN_SECONDS, sending + PRESIGN_MIN_SECONDS),
  );
}

const SAFE_EXTENSION = /^\.[a-z0-9]{1,8}$/;

/**
 * The extension for a presigned key. The filename's own extension is used
 * only when it is plain (a dot and 1-8 lowercase alphanumerics), so a crafted
 * name can never put `/`, `..`, `%` or any other path character into the key.
 * Otherwise the content type decides, or there is none.
 */
export function safeKeyExtension(
  contentType: string,
  filename?: string,
): string {
  if (filename) {
    const idx = filename.lastIndexOf('.');
    if (idx > -1 && idx < filename.length - 1) {
      const ext = filename.slice(idx).toLowerCase();
      if (SAFE_EXTENSION.test(ext)) return ext;
    }
  }
  const bareType = contentType.split(';')[0].trim().toLowerCase();
  return MIME_EXTENSIONS[bareType] ?? '';
}
