// Hand-rolled: these are the platforms' own published send limits, specific to
// what each of our DM adapters sends and how (by link or by upload). No
// package holds them.
import {
  PLATFORM_CONFIG,
  type SupportedPlatform,
} from '../../drizzle/schema/channels.schema';
import {
  r2MaxBytes,
  type R2MediaKind,
} from '../../media/cloudflare-r2.service';
import type { DmAttachmentKind } from '../adapters/inbox-adapter.interface';

/**
 * What a DM attachment may be on each platform, checked before anything is
 * sent (the frontend checks the same table before it uploads).
 *
 * Sources, read 2026-12-21:
 * - WhatsApp: https://developers.facebook.com/docs/whatsapp/cloud-api/reference/media#supported-media-types
 *   image jpeg/png/webp 5 MB, video mp4/3gpp 16 MB, audio aac/amr/mpeg/mp4/ogg 16 MB, document 100 MB.
 * - Telegram: https://core.telegram.org/bots/api#sending-files
 *   multipart upload (what our adapter does): "10 MB max size for photos, 50 MB for other files".
 * - Messenger: https://developers.facebook.com/docs/messenger-platform/send-messages/saving-assets
 *   "up to 25 MB in size"; "image — 8 MB max for URL uploads" (our adapter sends by URL).
 * - Instagram: https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/messaging-api
 *   image png/jpeg 8 MB, and "the URL for the image or GIF" (so gif too); video mp4/ogg/avi/mov/webm 25 MB;
 *   audio aac/m4a/wav/mp4 25 MB; file PDF 25 MB.
 * - Discord: https://docs.discord.com/developers/reference#uploading-files
 *   "The default limit is 20 MiB for all users".
 * - Mastodon: https://docs.joinmastodon.org/user/posting/#attachments
 *   images 16 MB, video and audio 99 MB (instances report 16777216 / 103809024 bytes); no documents.
 * - Bluesky: chat has no attachment API.
 * - Slack: no limit below our own upload caps.
 *
 * Neither Meta nor Telegram says whether its "MB" is SI or MiB; Discord and
 * Mastodon say MiB. Every limit is read as MiB, the more permissive reading:
 * refusing a file the platform takes is worse than letting through one it
 * refuses (the platform's own error still reaches the person).
 *
 * Our own upload cap (`r2MaxBytes`) applies only to a file that went through
 * our inbox presign; a Library / Drive / Canva file never did, so only the
 * platform's limit holds it.
 */

type LimitKind = 'image' | 'video' | 'audio' | 'file';

interface KindRule {
  /** The platform's limit; null when only our upload cap applies. */
  maxBytes: number | null;
  /** The limit as the copy says it. */
  mb: number | null;
  /** The bare MIME types taken; absent = any type. */
  types?: RegExp;
}

/** The platform takes no file of this kind at all. */
const NONE = 'none' as const;

interface PlatformRules {
  image: KindRule | typeof NONE;
  video: KindRule | typeof NONE;
  audio: KindRule | typeof NONE;
  file: KindRule | typeof NONE;
  /**
   * The adapter converts a voice note to Ogg/Opus before it is sent, so the
   * recording's own type and size are not what the platform receives.
   */
  convertsVoice?: boolean;
}

const MIB = 1024 * 1024;

const mib = (mb: number, types?: RegExp): KindRule => ({
  maxBytes: mb * MIB,
  mb,
  ...(types ? { types } : {}),
});
const OUR_CAP: KindRule = { maxBytes: null, mb: null };

const RULES: Partial<Record<SupportedPlatform, PlatformRules>> = {
  whatsapp: {
    image: mib(5, /^image\/(jpeg|png|webp)$/),
    video: mib(16, /^video\/(mp4|3gpp)$/),
    audio: mib(16, /^audio\/(aac|amr|mpeg|mp4|x-m4a|ogg)$/),
    file: mib(100),
    convertsVoice: true,
  },
  telegram: {
    image: mib(10),
    video: mib(50),
    audio: mib(50),
    file: mib(50),
    convertsVoice: true,
  },
  facebook: {
    image: mib(8),
    video: mib(25),
    audio: mib(25),
    file: mib(25),
  },
  instagram: {
    image: mib(8, /^image\/(jpeg|png|gif)$/),
    video: mib(25, /^video\/(mp4|ogg|x-msvideo|avi|quicktime|webm)$/),
    audio: mib(25, /^audio\/(aac|mp4|x-m4a|m4a|wav|x-wav|wave|vnd\.wave)$/),
    file: mib(25, /^application\/pdf$/),
  },
  discord: {
    image: mib(20),
    video: mib(20),
    audio: mib(20),
    file: mib(20),
  },
  slack: { image: OUR_CAP, video: OUR_CAP, audio: OUR_CAP, file: OUR_CAP },
  mastodon: {
    image: mib(16),
    video: mib(99),
    audio: mib(99),
    file: NONE,
  },
  bluesky: { image: NONE, video: NONE, audio: NONE, file: NONE },
};

const KIND_WORD: Record<LimitKind, string> = {
  image: 'photos',
  video: 'videos',
  audio: 'audio files',
  file: 'files',
};

/** Extensions for MIME types whose subtype is not one. */
const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'JPG',
  'image/svg+xml': 'SVG',
  'video/quicktime': 'MOV',
  'video/x-msvideo': 'AVI',
  'video/3gpp': '3GP',
  'audio/mpeg': 'MP3',
  'audio/x-m4a': 'M4A',
  'audio/mp4': 'M4A',
  'audio/x-wav': 'WAV',
  'text/plain': 'TXT',
  'application/msword': 'DOC',
  'application/vnd.ms-excel': 'XLS',
  'application/vnd.ms-powerpoint': 'PPT',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    'DOCX',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'XLSX',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation':
    'PPTX',
  'application/x-zip-compressed': 'ZIP',
};

export interface DmFileCheck {
  kind: DmAttachmentKind;
  contentType: string;
  size?: number | null;
  name?: string | null;
  url?: string | null;
}

export interface DmFileCheckOptions {
  /**
   * The inbox R2 kind whose folder the file was uploaded into through our
   * presign, so our cap for that kind held it. Null / absent for a file that
   * came from anywhere else (Media Library, Drive, Canva).
   */
  uploadedAs?: R2MediaKind | null;
}

/** Types that say nothing about the file: the type rule is skipped for them. */
const UNKNOWN_TYPES: ReadonlySet<string> = new Set([
  '',
  'application/octet-stream',
]);

/** The bare, lower-case MIME type; `image/jpg` (not registered, but common) as `image/jpeg`. */
function bareType(contentType: string): string {
  const t = contentType.split(';')[0].trim().toLowerCase();
  return t === 'image/jpg' ? 'image/jpeg' : t;
}

/** A `.pdf` name or URL path, as the Instagram adapter's `isPdf` reads it. */
function hasPdfName(file: DmFileCheck): boolean {
  if (/\.pdf$/i.test(file.name?.trim() ?? '')) return true;
  if (!file.url) return false;
  try {
    return /\.pdf$/i.test(new URL(file.url, 'https://x').pathname);
  } catch {
    return false;
  }
}

/** Whether the file passes the kind's type rule (none = any type). */
function typeAllowed(
  platform: string,
  kind: LimitKind,
  rule: KindRule,
  file: DmFileCheck,
  type: string,
): boolean {
  // A voice note's type was taken before this table existed; the adapters
  // send it as the platform's audio (or convert it). Only its size counts.
  if (!rule.types || file.kind === 'voice') return true;
  if (UNKNOWN_TYPES.has(type)) return true;
  if (rule.types.test(type)) return true;
  // The Instagram adapter sends a file whose name or URL ends in .pdf.
  return platform === 'instagram' && kind === 'file' && hasPdfName(file);
}

/** The file's type as the copy names it: its extension, else from the MIME. */
function extOf(file: DmFileCheck, type: string): string {
  const fromName = /\.([a-z0-9]{1,8})$/i.exec(file.name?.trim() ?? '')?.[1];
  if (fromName) return fromName.toUpperCase();
  if (MIME_EXT[type]) return MIME_EXT[type];
  const sub = type.split('/')[1] ?? '';
  const tail = sub.split(/[.+]/).pop() ?? '';
  return (tail.replace(/^x-/, '') || 'these').toUpperCase();
}

/**
 * Why `file` cannot be sent on `platform`, in the words the person reads, or
 * null when it can. The size limit is the platform's, or our own upload cap
 * when the file came through our upload and that cap is lower; an unknown
 * size checks the type only.
 */
export function dmFileRefusal(
  platform: string,
  file: DmFileCheck,
  opts: DmFileCheckOptions = {},
): string | null {
  const rules = RULES[platform as SupportedPlatform];
  if (!rules) return null;
  const label =
    PLATFORM_CONFIG[platform as SupportedPlatform]?.name ?? platform;
  const kind: LimitKind = file.kind === 'voice' ? 'audio' : file.kind;
  const rule = rules[kind];
  const type = bareType(file.contentType ?? '');

  if (rule === NONE) return `${label} doesn't take ${extOf(file, type)} files.`;

  if (!typeAllowed(platform, kind, rule, file, type)) {
    return `${label} doesn't take ${extOf(file, type)} files.`;
  }

  const size = file.size;
  if (typeof size !== 'number' || !Number.isFinite(size)) return null;

  const converted = file.kind === 'voice' && rules.convertsVoice === true;
  const platformCap = converted ? null : rule.maxBytes;
  const ourCap = opts.uploadedAs ? r2MaxBytes(opts.uploadedAs) : null;
  const useOurs =
    ourCap !== null && (platformCap === null || ourCap < platformCap);
  const max = useOurs ? ourCap : platformCap;
  if (max === null || size <= max) return null;
  const mb = useOurs ? Math.floor(max / MIB) : rule.mb;
  return `${label} takes ${KIND_WORD[kind]} up to ${mb} MB.`;
}
