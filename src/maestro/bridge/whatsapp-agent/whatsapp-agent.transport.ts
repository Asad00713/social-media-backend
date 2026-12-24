import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { fetchPublicMedia } from '../../../common/net/public-fetch';
import { decrypt } from '../../../common/utils/encryption.util';
import { UsersService } from '../../../users/users.service';
import type { MaestroChannelLink } from '../../../drizzle/schema/maestro-links.schema';
import type { MaestroWhatsAppAgent } from '../../../drizzle/schema/maestro-whatsapp-agents.schema';
import { BridgeLinkService } from '../services/bridge-link.service';
import {
  AGENT_MEDIA_MAX_BYTES,
  AgentApiError,
  WhatsAppAgentApiClient,
  type AgentMediaType,
} from './agent-api.client';
import { AgentSendLimiter, WA_AGENT_LIMITER } from './agent-send-limiter';
import {
  WhatsAppAgentMediaService,
  bareMime,
  type InboundMedia,
  type MediaIngestResult,
} from './agent-media.service';
import type { WhatsAppAgentJobData } from './agent-poller.supervisor';
import {
  WhatsAppAgentRepository,
  agentExternalId,
} from './whatsapp-agent.repository';

/** WhatsApp's text cap (manual §1). */
export const WA_AGENT_MAX_TEXT = 4096;

/**
 * The one line a message we cannot open gets (a type the manual may add
 * later, or a media object with no id). Text, image, audio (voice notes
 * included), video, document and sticker all reach Maestro; reactions are
 * logged and dropped by the processor.
 */
export const WA_AGENT_UNSUPPORTED_REPLY =
  "I can't open that kind of message — send me text, a photo, a file or a voice note.";

/**
 * Real media per reply: each is an upload + a send, and both count against
 * WhatsApp's 12/min (§6). The rest go as one text message of links.
 */
export const WA_AGENT_MAX_MEDIA_PER_REPLY = 3;

/** What WhatsApp plays inline when we send it (§4 Accepted media types). */
const OUTBOUND_MEDIA_TYPE: Record<string, AgentMediaType> = {
  'image/jpeg': 'image',
  'image/png': 'image',
  'video/mp4': 'video',
  'video/3gpp': 'video',
  // A file Maestro made (export_file) goes as a document. WhatsApp takes
  // PDF and xlsx documents; a CSV (not on its list) falls back to its link.
  'application/pdf': 'document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
    'document',
};

/** WhatsApp lets a typing indicator live 25 s; refresh a little before. */
const TYPING_REFRESH_MS = 20_000;

/** Resends of a send WhatsApp says it did not accept (429, 503/131016). */
const MAX_RESENDS = 3;

/** Channel-agnostic reply surface, the processor's `BridgeReplier`. */
export interface AgentReplier {
  sendText(text: string): Promise<void>;
  sendChoices(prompt: string, labels: string[]): Promise<void>;
  /**
   * The turn's media (search results, a generated image, an exported
   * PDF/xlsx ...) as real WhatsApp image/video/document messages with the
   * title as caption -- up to
   * WA_AGENT_MAX_MEDIA_PER_REPLY; the rest, and any that cannot be sent
   * (wrong type, too big, upload failed), as one message of links.
   */
  sendMedia(items: Array<{ url: string; title?: string }>): Promise<void>;
}

export interface AgentContext {
  row: MaestroWhatsAppAgent;
  link: MaestroChannelLink;
  apiKey: string;
  /** The `from` of THIS inbound message: ids may change (manual §Stability). */
  to: string;
  email: string | null;
}

export interface TypingHandle {
  stop(): void;
}

export { WA_AGENT_LIMITER };

/**
 * Split a reply at 4096, preferring a paragraph break, then a sentence or
 * line break, then a hard cut (never through a surrogate pair). Fewer,
 * larger messages: WhatsApp allows only 12 sends a minute.
 */
export function splitForWhatsApp(
  text: string,
  max: number = WA_AGENT_MAX_TEXT,
): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = window.lastIndexOf('\n\n');
    if (cut < max / 2) {
      const sentence = Math.max(
        window.lastIndexOf('. '),
        window.lastIndexOf('! '),
        window.lastIndexOf('? '),
        window.lastIndexOf('\n'),
      );
      cut = sentence >= max / 2 ? sentence + 1 : max;
    }
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The WhatsApp-agent transport the bridge processor uses: resolve a job to
 * its connection, send replies (chunked, serialised and rate-limited per
 * agent, retried only when WhatsApp says the message was NOT sent), and show
 * the read receipt + typing indicator.
 *
 * Media both ways (manual §4): an inbound file is fetched, checked and
 * stored by `WhatsAppAgentMediaService` (`ingestMedia`); an outbound one is
 * re-fetched through the SSRF guard, uploaded (POST /media) and sent as an
 * image/video message (`replier().sendMedia`). Every API call takes a slot
 * of its own §6 window first.
 *
 * A send never throws. The processor's job has `attempts: 2`, and a throw
 * after a turn started would rerun the turn and answer twice -- the same
 * "never rethrow after a send started" rule `answerComingSoon` follows. A
 * failed send is logged with WhatsApp's fbtrace id instead.
 */
@Injectable()
export class WhatsAppAgentTransport {
  private readonly logger = new Logger(WhatsAppAgentTransport.name);
  /** Overridable in specs so retry backoff does not take seconds. */
  backoffMs = (attempt: number) => 2000 * 2 ** attempt;
  /**
   * Fetch an outbound media url: the SSRF-guarded fetch the runtimes use for
   * attachments (public hosts only, each redirect re-checked, body capped).
   * Overridable in specs, whose media server is on localhost.
   */
  fetchMedia = (url: string, maxBytes: number): Promise<Response> =>
    fetchPublicMedia(url, { maxBytes });

  constructor(
    private readonly repo: WhatsAppAgentRepository,
    private readonly api: WhatsAppAgentApiClient,
    @Inject(WA_AGENT_LIMITER) private readonly limiter: AgentSendLimiter,
    private readonly links: BridgeLinkService,
    private readonly users: UsersService,
    // Last and @Optional so the positional specs keep building; MaestroModule
    // always provides it (pinned by whatsapp-agent-wiring.spec.ts).
    @Optional() private readonly media?: WhatsAppAgentMediaService,
  ) {}

  /**
   * An inbound file, ready for a turn (or the line to send instead). Never
   * throws.
   */
  async ingestMedia(
    ctx: AgentContext,
    media: InboundMedia,
  ): Promise<MediaIngestResult> {
    if (!this.media) {
      this.logger.error('whatsapp-agent media but no media service wired');
      return { status: 'refused', reply: WA_AGENT_UNSUPPORTED_REPLY };
    }
    return this.media.ingest(ctx, media);
  }

  /**
   * The connection behind a job, or null to drop it (row gone, broken or
   * disconnected, link revoked). Reads only: the launch gate runs before
   * anything is written.
   */
  async open(data: WhatsAppAgentJobData): Promise<AgentContext | null> {
    const row = await this.repo.findById(data.agentRowId);
    if (!row || !row.apiKeyEncrypted) return null;
    if (row.status !== 'awaiting_hello' && row.status !== 'active') return null;
    const link = await this.links.findLink('whatsapp', agentExternalId(row.id));
    if (!link) return null;
    let apiKey: string;
    try {
      apiKey = decrypt(row.apiKeyEncrypted);
    } catch {
      this.logger.error(`agent ${row.id}: stored key does not decrypt`);
      return null;
    }
    let email: string | null = null;
    try {
      email = (await this.users.findOne(link.userId)).email ?? null;
    } catch {
      email = null; // an unknown user is not a tester
    }
    return { row, link, apiKey, to: data.message.from, email };
  }

  /** Remember the creator's latest id; true when this was the first hello. */
  async recordInbound(
    ctx: AgentContext,
    data: WhatsAppAgentJobData,
  ): Promise<boolean> {
    const { firstHello } = await this.repo.recordInbound(ctx.row.id, {
      from: data.message.from,
      profileName: data.profileName,
    });
    return firstHello;
  }

  /** Read receipt only (no typing: we will not run a turn). */
  async markRead(ctx: AgentContext, messageId: string): Promise<void> {
    if (!(await this.limiter.tryStatus(ctx.row.id))) return;
    await this.api.markRead(ctx.apiKey, messageId).catch(() => undefined);
  }

  /**
   * Read receipt + typing now, refreshed every 20 s until `stop()` (the
   * replier stops it on the first send). Failures are ignored: 503 here is
   * allowed and cosmetic (manual §5 Statuses).
   */
  startTyping(ctx: AgentContext, messageId: string): TypingHandle {
    const ping = async () => {
      if (!(await this.limiter.tryStatus(ctx.row.id))) return;
      await this.api
        .markRead(ctx.apiKey, messageId, { typing: true })
        .catch(() => undefined);
    };
    void ping();
    const timer = setInterval(() => void ping(), TYPING_REFRESH_MS);
    timer.unref?.();
    return { stop: () => clearInterval(timer) };
  }

  replier(ctx: AgentContext, typing?: TypingHandle): AgentReplier {
    const send = async (text: string) => {
      for (const chunk of splitForWhatsApp(text)) {
        typing?.stop();
        await this.limiter
          .send(ctx.row.id, () =>
            this.sendOnce(() => {
              const previewUrl = /https?:\/\//i.test(chunk);
              return this.api.sendText(ctx.apiKey, ctx.to, chunk, {
                previewUrl,
              });
            }),
          )
          .catch((err) => this.logSendFailure(ctx, err));
      }
    };
    return {
      sendText: send,
      sendChoices: async (prompt, labels) => {
        const list = labels.map((l, i) => `${i + 1}. ${l}`).join('\n');
        await send(`${prompt}\n\n${list}\n\nReply with the number.`);
      },
      sendMedia: async (items) => {
        const links: string[] = [];
        let sent = 0;
        for (const item of items) {
          if (sent < WA_AGENT_MAX_MEDIA_PER_REPLY) {
            const outcome = await this.sendOneMedia(ctx, item, typing);
            if (outcome !== 'fallback') {
              sent += 1;
              continue;
            }
          }
          links.push(item.url);
        }
        if (links.length) await send(links.join('\n'));
      },
    };
  }

  /**
   * One outbound file as a real WhatsApp message: fetch (SSRF-guarded) ->
   * POST /media -> POST /messages with the caption. 'fallback' = nothing was
   * sent, so the caller sends the link instead. An upload slot is only taken
   * if free NOW: waiting for one would hold the reply back.
   */
  private async sendOneMedia(
    ctx: AgentContext,
    item: { url: string; title?: string },
    typing?: TypingHandle,
  ): Promise<'sent' | 'unknown' | 'fallback'> {
    let type: AgentMediaType | undefined;
    let buffer: Buffer;
    let mime: string;
    try {
      const res = await this.fetchMedia(item.url, AGENT_MEDIA_MAX_BYTES.video);
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return 'fallback';
      }
      mime = bareMime(res.headers.get('content-type'));
      type = OUTBOUND_MEDIA_TYPE[mime];
      if (!type) {
        await res.body?.cancel().catch(() => undefined);
        return 'fallback';
      }
      buffer = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      this.logger.warn(
        `agent ${ctx.row.id}: outbound media fetch failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return 'fallback';
    }
    if (buffer.length === 0 || buffer.length > AGENT_MEDIA_MAX_BYTES[type]) {
      return 'fallback';
    }
    if (!(await this.limiter.tryMedia(ctx.row.id, 'post'))) return 'fallback';
    let mediaId: string;
    try {
      ({ id: mediaId } = await this.api.uploadMedia(
        ctx.apiKey,
        buffer,
        mime,
        outboundFilename(item.url, mime),
      ));
    } catch (err) {
      this.logSendFailure(ctx, err);
      return 'fallback';
    }
    typing?.stop();
    const mediaType = type;
    try {
      await this.limiter.send(ctx.row.id, () =>
        this.sendOnce(() =>
          this.api.sendMedia(ctx.apiKey, ctx.to, mediaType, {
            id: mediaId,
            caption: item.title,
            // A document shows its file name (report.xlsx), not "media".
            ...(mediaType === 'document'
              ? { filename: outboundFilename(item.url, mime) }
              : {}),
          }),
        ),
      );
      return 'sent';
    } catch (err) {
      this.logSendFailure(ctx, err);
      // A 500 or a lost connection may still have delivered it: sending the
      // link as well could show the user the same thing twice.
      const unknown =
        err instanceof AgentApiError &&
        (err.http === 500 || err.kind !== 'api');
      return unknown ? 'unknown' : 'fallback';
    }
  }

  /**
   * One message, with the manual's retry rules (§1 Retrying a send):
   * 2xx done; 429 and 503 (not sent) back off and resend; any other 4xx is
   * final; a 500, a timeout or a dropped connection leave it UNKNOWN whether
   * it was delivered, so it is never resent (a resend could duplicate it).
   */
  private async sendOnce(post: () => Promise<unknown>): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await post();
        return;
      } catch (err) {
        const retryable =
          err instanceof AgentApiError &&
          (err.isRateLimited() || err.isNotAccepted());
        if (!retryable || attempt >= MAX_RESENDS) throw err;
        await sleep(this.backoffMs(attempt));
      }
    }
  }

  private logSendFailure(ctx: AgentContext, err: unknown): void {
    if (err instanceof AgentApiError) {
      const unknownOutcome = err.http === 500 || err.kind !== 'api';
      this.logger.warn(
        `agent ${ctx.row.id}: send ${
          unknownOutcome ? 'outcome unknown, not resent' : 'failed'
        } (${err.http}/${err.code ?? '-'}${
          err.fbtraceId ? ` trace ${err.fbtraceId}` : ''
        })`,
      );
      return;
    }
    this.logger.warn(
      `agent ${ctx.row.id}: send failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/** A filename WhatsApp shows for an outbound file: the url's last segment. */
function outboundFilename(url: string, mime: string): string {
  const ext =
    mime === 'image/png'
      ? '.png'
      : mime.startsWith('video/')
        ? '.mp4'
        : mime === 'application/pdf'
          ? '.pdf'
          : mime.includes('spreadsheetml')
            ? '.xlsx'
            : '.jpg';
  try {
    const last = decodeURIComponent(
      new URL(url).pathname.split('/').pop() ?? '',
    );
    if (/^[\w.\- ]{1,100}\.[a-z0-9]{2,5}$/i.test(last)) return last;
  } catch {
    // fall through
  }
  return `media${ext}`;
}
