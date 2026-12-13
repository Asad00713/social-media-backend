import { Inject, Injectable, Logger } from '@nestjs/common';
import { decrypt } from '../../../common/utils/encryption.util';
import { UsersService } from '../../../users/users.service';
import type { MaestroChannelLink } from '../../../drizzle/schema/maestro-links.schema';
import type { MaestroWhatsAppAgent } from '../../../drizzle/schema/maestro-whatsapp-agents.schema';
import { BridgeLinkService } from '../services/bridge-link.service';
import { AgentApiError, WhatsAppAgentApiClient } from './agent-api.client';
import { AgentSendLimiter } from './agent-send-limiter';
import type { WhatsAppAgentJobData } from './agent-poller.supervisor';
import {
  WhatsAppAgentRepository,
  agentExternalId,
} from './whatsapp-agent.repository';

/** WhatsApp's text cap (manual §1). */
export const WA_AGENT_MAX_TEXT = 4096;

/**
 * v1 is TEXT ONLY: every other inbound type (image, audio/voice, video,
 * document, sticker, ...) gets this one line and no Maestro turn.
 *
 * TODO(whatsapp-agent media): pass every file type to the AI and let it
 * decide whether to accept or reject it -- GET /media/<id>, fetch the url with
 * the same bearer (manual §4), store it, and hand it to the turn as an
 * attachment. Until then nothing but text reaches Maestro.
 */
export const WA_AGENT_TEXT_ONLY_REPLY =
  'For now I can only read text messages — please type your request.';

/** WhatsApp lets a typing indicator live 25 s; refresh a little before. */
const TYPING_REFRESH_MS = 20_000;

/** Resends of a send WhatsApp says it did not accept (429, 503/131016). */
const MAX_RESENDS = 3;

/** Channel-agnostic reply surface, the processor's `BridgeReplier`. */
export interface AgentReplier {
  sendText(text: string): Promise<void>;
  sendChoices(prompt: string, labels: string[]): Promise<void>;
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

export const WA_AGENT_LIMITER = 'WA_AGENT_LIMITER';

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

  constructor(
    private readonly repo: WhatsAppAgentRepository,
    private readonly api: WhatsAppAgentApiClient,
    @Inject(WA_AGENT_LIMITER) private readonly limiter: AgentSendLimiter,
    private readonly links: BridgeLinkService,
    private readonly users: UsersService,
  ) {}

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
          .send(ctx.row.id, () => this.sendOnce(ctx, chunk))
          .catch((err) => this.logSendFailure(ctx, err));
      }
    };
    return {
      sendText: send,
      sendChoices: async (prompt, labels) => {
        const list = labels.map((l, i) => `${i + 1}. ${l}`).join('\n');
        await send(`${prompt}\n\n${list}\n\nReply with the number.`);
      },
    };
  }

  /**
   * One message, with the manual's retry rules (§1 Retrying a send):
   * 2xx done; 429 and 503 (not sent) back off and resend; any other 4xx is
   * final; a 500, a timeout or a dropped connection leave it UNKNOWN whether
   * it was delivered, so it is never resent (a resend could duplicate it).
   */
  private async sendOnce(ctx: AgentContext, chunk: string): Promise<void> {
    const previewUrl = /https?:\/\//i.test(chunk);
    for (let attempt = 0; ; attempt++) {
      try {
        await this.api.sendText(ctx.apiKey, ctx.to, chunk, { previewUrl });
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
