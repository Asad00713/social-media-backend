import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { ElevenLabsSttService } from '../../../ai/services/elevenlabs-stt.service';
import {
  AI_CREDITS_EXHAUSTED_CODE,
  AI_DAILY_CAP_CODE,
  AI_NOT_IN_PLAN_CODE,
  AiTokenService,
} from '../../../ai/services/ai-token.service';
import { planAllows, toPlanCode } from '../../../billing/plan/plan-features';
import { SubscriptionLookupService } from '../../../billing/services/subscription-lookup.service';
import {
  CloudflareR2Service,
  type R2MediaKind,
} from '../../../media/cloudflare-r2.service';
import {
  MAESTRO_IMAGE_MAX_BYTES,
  MAESTRO_IMAGE_MIME,
  MAESTRO_PDF_MAX_BYTES,
  MAESTRO_PDF_MIME,
} from '../../dto/send-message.dto';
import type {
  MaestroAttachment,
  MaestroStoredAttachmentKind,
  MaestroVoiceNote,
} from '../../maestro.types';
import {
  AGENT_MEDIA_MAX_BYTES,
  AGENT_MEDIA_TYPES,
  AgentMediaError,
  WhatsAppAgentApiClient,
  type AgentInboundMessage,
  type AgentMediaType,
} from './agent-api.client';
import { AgentSendLimiter, WA_AGENT_LIMITER } from './agent-send-limiter';
import type { AgentContext } from './whatsapp-agent.transport';

/** One media object off an inbound message (§2 Inbound media objects). */
export interface InboundMedia {
  type: AgentMediaType;
  id: string;
  mimeType: string | null;
  /** Base64 SHA-256 of the bytes, as WhatsApp sent it. */
  sha256: string | null;
  caption: string | null;
  filename: string | null;
  /** `audio.voice` -- the key is present only on a voice note. */
  voice: boolean;
}

/** The media object of a message, or null for text / reaction / unknown. */
export function parseInboundMedia(
  msg: AgentInboundMessage,
): InboundMedia | null {
  if (!AGENT_MEDIA_TYPES.includes(msg.type as AgentMediaType)) return null;
  const type = msg.type as AgentMediaType;
  const obj = msg[type] as Record<string, unknown> | undefined;
  if (!obj || typeof obj.id !== 'string' || !obj.id) return null;
  const str = (v: unknown) =>
    typeof v === 'string' && v.trim() ? v.trim() : null;
  return {
    type,
    id: obj.id,
    mimeType: str(obj.mime_type),
    sha256: str(obj.sha256),
    caption: str(obj.caption),
    filename: str(obj.filename),
    voice: type === 'audio' && obj.voice === true,
  };
}

/** What the bridge does with one inbound media message. */
export type MediaIngestResult =
  /** Run a turn with this file attached; `text` is the caption or a prompt. */
  | { status: 'attachment'; attachment: MaestroAttachment; text: string }
  /** Run a turn whose text is this voice note's transcript. */
  | { status: 'voice'; text: string; voiceNote: MaestroVoiceNote }
  /** Run no turn; send this line. */
  | { status: 'refused'; reply: string };

/** The user-facing lines. Short: they arrive on a phone. */
export const WA_MEDIA_REPLIES = {
  CORRUPT:
    "That file didn't arrive intact, so I didn't open it — please send it again.",
  DOWNLOAD_FAILED: "I couldn't download that file — please send it again.",
  TOO_LARGE:
    'That file is too large for me to open — please send a smaller one.',
  STORE_FAILED: "I couldn't save that file — please try again in a moment.",
  VOICE_FAILED: "I couldn't hear that voice note — please type it.",
  VOICE_PLAN:
    'Voice notes need the Basic plan or higher, so I couldn’t transcribe that one — please type it.',
} as const;

/** Bare, lower-case MIME type ("audio/ogg; codecs=opus" -> "audio/ogg"). */
export function bareMime(mime: string | null | undefined): string {
  return (mime ?? '').split(';')[0].trim().toLowerCase();
}

const EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'video/3gpp': '.3gp',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/mpeg': '.mp3',
  'audio/aac': '.aac',
  'audio/amr': '.amr',
  'audio/mp4': '.m4a',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
};

/**
 * Which `MaestroAttachment.kind` a file gets. Only an image (a photo, or a
 * picture sent as a document) within Maestro's image cap and a PDF within its
 * PDF cap are read by the model; everything else is stored and named to it.
 */
export function attachmentKindFor(
  type: AgentMediaType,
  mime: string,
  size: number,
): MaestroStoredAttachmentKind {
  if (type === 'sticker') return 'file';
  if (type === 'video') return 'video';
  if (type === 'audio') return 'audio';
  if (
    (type === 'image' || type === 'document') &&
    (MAESTRO_IMAGE_MIME as readonly string[]).includes(mime)
  ) {
    return size <= MAESTRO_IMAGE_MAX_BYTES ? 'image' : 'file';
  }
  if (type === 'document' && mime === MAESTRO_PDF_MIME) {
    return size <= MAESTRO_PDF_MAX_BYTES ? 'pdf' : 'file';
  }
  return 'file';
}

/** The R2 prefix a file is stored under (same buckets as chat attachments). */
function r2KindFor(
  kind: MaestroStoredAttachmentKind,
  mime: string,
): R2MediaKind {
  if (kind === 'image') return 'image';
  if (kind === 'video' && /^video\/(mp4|webm|quicktime)$/.test(mime)) {
    return 'video';
  }
  if (kind === 'audio' && /^audio\/(webm|ogg|mp4|mpeg|wav|aac)$/.test(mime)) {
    return 'audio';
  }
  // PDFs go under 'file' exactly like a web chat PDF; 'file' takes any type.
  return 'file';
}

/** The turn text for a file sent without a caption. */
function neutralPrompt(type: AgentMediaType, name: string): string {
  switch (type) {
    case 'image':
      return '(sent an image)';
    case 'video':
      return '(sent a video)';
    case 'audio':
      return '(sent an audio file)';
    case 'sticker':
      return '(sent a sticker)';
    default:
      return `(sent a file "${name}")`;
  }
}

/**
 * Brings an inbound WhatsApp-agent file into Maestro: GET /media/<id> (rate
 * limited), download with the bearer (capped, digest-checked), store in R2,
 * then either an attachment for the turn or -- for a voice note -- the
 * transcript as the turn's text.
 *
 * Never throws: every failure is a `refused` with a line for the user, so the
 * processor can answer without running (or retrying) a turn.
 *
 * Voice notes are transcribed by the same ElevenLabs service and the same
 * gate + meter as web dictation (`POST /ai/workspaces/:id/transcribe`):
 * the `media:video-edit` plan feature (Basic and up; a plan lookup that
 * throws fails open, like PlanFeatureGuard) and `speech_to_text` AI credits.
 */
@Injectable()
export class WhatsAppAgentMediaService {
  private readonly logger = new Logger(WhatsAppAgentMediaService.name);

  constructor(
    private readonly api: WhatsAppAgentApiClient,
    @Inject(WA_AGENT_LIMITER) private readonly limiter: AgentSendLimiter,
    private readonly r2: CloudflareR2Service,
    private readonly stt: ElevenLabsSttService,
    private readonly tokens: AiTokenService,
    private readonly subscriptions: SubscriptionLookupService,
  ) {}

  async ingest(
    ctx: AgentContext,
    media: InboundMedia,
  ): Promise<MediaIngestResult> {
    const fetched = await this.fetchBytes(ctx, media);
    if ('reply' in fetched) return { status: 'refused', reply: fetched.reply };
    const { buffer, mime } = fetched;
    const workspaceId = ctx.link.defaultWorkspaceId;

    if (media.voice) return this.voice(ctx, media, buffer, mime);

    const kind = attachmentKindFor(media.type, mime, buffer.length);
    const name = media.filename ?? `whatsapp-${media.type}${EXT[mime] ?? ''}`;
    let url: string;
    try {
      ({ publicUrl: url } = await this.r2.uploadBuffer({
        kind: r2KindFor(kind, mime),
        workspaceId,
        buffer,
        contentType: mime,
        filename: name,
      }));
    } catch (err) {
      this.logger.warn(
        `agent ${ctx.row.id}: storing ${media.type} failed: ${errText(err)}`,
      );
      return { status: 'refused', reply: WA_MEDIA_REPLIES.STORE_FAILED };
    }
    return {
      status: 'attachment',
      attachment: { url, mediaType: mime, kind, name, size: buffer.length },
      text: media.caption ?? neutralPrompt(media.type, name),
    };
  }

  /** Metadata + bytes, or the line to send instead. */
  private async fetchBytes(
    ctx: AgentContext,
    media: InboundMedia,
  ): Promise<{ buffer: Buffer; mime: string } | { reply: string }> {
    const cap = AGENT_MEDIA_MAX_BYTES[media.type];
    try {
      const meta = await this.limiter.media(ctx.row.id, 'get', () =>
        this.api.getMediaMeta(ctx.apiKey, media.id),
      );
      if (meta.fileSize !== null && meta.fileSize > cap) {
        return { reply: WA_MEDIA_REPLIES.TOO_LARGE };
      }
      const { buffer, contentType } = await this.api.downloadMedia(
        ctx.apiKey,
        meta.url,
        {
          maxBytes: cap,
          sha256Base64: media.sha256,
          sha256Hex: meta.sha256Hex,
        },
      );
      const mime =
        bareMime(media.mimeType) ||
        bareMime(meta.mimeType) ||
        bareMime(contentType) ||
        'application/octet-stream';
      return { buffer, mime };
    } catch (err) {
      if (err instanceof AgentMediaError) {
        this.logger.warn(
          `agent ${ctx.row.id}: ${media.type} refused (${err.reason})`,
        );
        if (err.reason === 'sha_mismatch') {
          return { reply: WA_MEDIA_REPLIES.CORRUPT };
        }
        if (err.reason === 'too_large') {
          return { reply: WA_MEDIA_REPLIES.TOO_LARGE };
        }
        return { reply: WA_MEDIA_REPLIES.DOWNLOAD_FAILED };
      }
      this.logger.warn(
        `agent ${ctx.row.id}: ${media.type} download failed: ${errText(err)}`,
      );
      return { reply: WA_MEDIA_REPLIES.DOWNLOAD_FAILED };
    }
  }

  private async voice(
    ctx: AgentContext,
    media: InboundMedia,
    buffer: Buffer,
    mime: string,
  ): Promise<MediaIngestResult> {
    const workspaceId = ctx.link.defaultWorkspaceId;
    const userId = ctx.link.userId;
    if (!(await this.voiceAllowed(workspaceId))) {
      return { status: 'refused', reply: WA_MEDIA_REPLIES.VOICE_PLAN };
    }
    if (!this.stt.isReady()) {
      this.logger.warn('voice note: ElevenLabs is not configured');
      return { status: 'refused', reply: WA_MEDIA_REPLIES.VOICE_FAILED };
    }
    let transcript: {
      text: string;
      language?: string;
      durationSeconds?: number;
    };
    try {
      ({ result: transcript } = await this.tokens.executeWithTokens(
        workspaceId,
        userId,
        'speech_to_text',
        undefined,
        'WhatsApp voice note',
        async () => {
          const t = await this.stt.transcribe(
            buffer,
            `voice-note${EXT[mime] ?? ''}`,
            mime,
          );
          return { result: t, outputLength: t.text.length };
        },
      ));
    } catch (err) {
      const credits = creditsRefusal(err);
      if (credits) {
        return {
          status: 'refused',
          reply: `${credits} I couldn't transcribe that voice note — please type it.`,
        };
      }
      this.logger.warn(
        `agent ${ctx.row.id}: voice note STT failed: ${errText(err)}`,
      );
      return { status: 'refused', reply: WA_MEDIA_REPLIES.VOICE_FAILED };
    }
    const text = transcript.text.trim();
    if (!text) {
      return { status: 'refused', reply: WA_MEDIA_REPLIES.VOICE_FAILED };
    }

    // The recording is kept for the web bubble; a failed store costs only
    // that, never the turn -- the words are what Maestro needs.
    let url: string | null = null;
    try {
      ({ publicUrl: url } = await this.r2.uploadBuffer({
        kind: /^audio\/(webm|ogg|mp4|mpeg|wav|aac)$/.test(mime)
          ? 'voice'
          : 'file',
        workspaceId,
        buffer,
        contentType: mime,
        filename: `voice-note${EXT[mime] ?? ''}`,
      }));
    } catch (err) {
      this.logger.warn(
        `agent ${ctx.row.id}: storing a voice note failed: ${errText(err)}`,
      );
    }
    return {
      status: 'voice',
      text,
      voiceNote: {
        url,
        mediaType: mime,
        size: buffer.length,
        durationSeconds:
          typeof transcript.durationSeconds === 'number'
            ? transcript.durationSeconds
            : null,
        language: transcript.language ?? null,
      },
    };
  }

  /**
   * The dictation route's plan gate (`media:video-edit`, Basic and up). A
   * resolved plan is an answer; a lookup that throws lets it through, as
   * PlanFeatureGuard does.
   */
  private async voiceAllowed(workspaceId: string): Promise<boolean> {
    try {
      const sub = await this.subscriptions.findByWorkspaceId(workspaceId);
      return planAllows(
        toPlanCode(sub?.planCode ?? 'FREE'),
        'media:video-edit',
      );
    } catch (err) {
      this.logger.error(
        `voice note plan lookup failed for ${workspaceId}; allowing: ${errText(err)}`,
      );
      return true;
    }
  }
}

const CREDIT_CODES = new Set<string>([
  AI_CREDITS_EXHAUSTED_CODE,
  AI_DAILY_CAP_CODE,
  AI_NOT_IN_PLAN_CODE,
]);

/** The meter's own sentence when it refused for credits, else null. */
function creditsRefusal(err: unknown): string | null {
  if (!(err instanceof HttpException)) return null;
  const body = err.getResponse() as { code?: unknown; message?: unknown };
  if (typeof body !== 'object' || !body) return null;
  if (typeof body.code !== 'string' || !CREDIT_CODES.has(body.code))
    return null;
  const msg = typeof body.message === 'string' ? body.message.trim() : '';
  return msg
    ? /[.!?]$/.test(msg)
      ? msg
      : `${msg}.`
    : 'You have no AI credits left.';
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
