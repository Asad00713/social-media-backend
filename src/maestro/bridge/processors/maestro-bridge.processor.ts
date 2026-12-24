import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job } from 'bullmq';
import { QUEUES } from '../../../queue/queue.module';
import { TelegramService } from '../../../channels/services/telegram.service';
import { WhatsAppService } from '../../../channels/services/whatsapp.service';
import { parseWhatsAppMessages } from '../../../channels/services/whatsapp-webhook.util';
import { WorkspaceService } from '../../../workspace/workspace.service';
import { UsersService } from '../../../users/users.service';
import { AnalyticsEventEmitter } from '../../../realtime/analytics-event-emitter.service';
import {
  MaestroService,
  type HeadlessConfirm,
  type HeadlessQuestionItem,
  type HeadlessTurnResult,
} from '../../services/maestro.service';
import {
  BridgeLinkService,
  type PendingChoice,
} from '../services/bridge-link.service';
import type { MaestroChannelLink } from '../../../drizzle/schema/maestro-links.schema';
import {
  MAESTRO_BRIDGE_COMING_SOON_TEXT,
  MaestroLaunch,
} from '../../maestro-launch';
import {
  WA_AGENT_UNSUPPORTED_REPLY,
  WhatsAppAgentTransport,
} from '../whatsapp-agent/whatsapp-agent.transport';
import type { WhatsAppAgentJobData } from '../whatsapp-agent/agent-poller.supervisor';
import { parseInboundMedia } from '../whatsapp-agent/agent-media.service';
import type { MaestroAttachment, MaestroVoiceNote } from '../../maestro.types';

/** Idle gap after which the next bridge message starts a fresh session/thread. */
const SESSION_GAP_MS = 12 * 60 * 60 * 1000;

/** The first reply on a freshly connected channel (every transport). */
export const BRIDGE_WELCOME_TEXT =
  '✅ Connected to Schedura. Send me anything — I can check your inbox, draft and publish posts, and more.\n\nTips: /switch to change workspace · /new for a fresh chat.';

/**
 * Sent instead of buttons for a confirm card that may only be approved in the
 * web app (team, billing, delete, … — or anything after outside content was
 * read). The card stays open in the shared conversation, so the panel can
 * approve or cancel it. No link: a URL here would be one more thing to leak.
 */
export const BRIDGE_WEB_APPROVAL_TEXT =
  'This needs your approval in Schedura — open the Maestro panel to approve or cancel it.';

/** Typed replies that answer a confirm card (case-insensitive). */
const APPROVE_WORDS = new Set(['yes', 'y', 'haan', 'ha']);
const DECLINE_WORDS = new Set(['no', 'cancel', 'nahi']);

/** A pick sent to the server as the answer to a confirm card. */
interface BridgeApproval {
  approval: { messageId: string; option: string };
  /** The conversation the card lives in (the thread may have rolled since). */
  conversationId?: string;
}

interface TelegramFrom {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
}

interface TelegramMessage {
  chat?: { id: number };
  from?: TelegramFrom;
  text?: string;
}

interface TelegramCallbackQuery {
  id: string;
  from?: TelegramFrom;
  message?: { chat?: { id: number } };
  data?: string;
}

/** Channel-agnostic way to push a reply / a choice prompt back to the user. */
interface BridgeReplier {
  sendText(text: string): Promise<void>;
  /** Render a list of options (inline buttons on Telegram, numbered on WhatsApp). */
  sendChoices(prompt: string, labels: string[]): Promise<void>;
  /**
   * The turn's media as real media messages (WhatsApp agent). Absent = each
   * url goes as its own text message (Telegram / Cloud API previews).
   */
  sendMedia?(items: Array<{ url: string; title?: string }>): Promise<void>;
}

/** What a bridge turn carries besides its text (WhatsApp agent media). */
interface BridgeTurnExtras {
  attachments?: MaestroAttachment[];
  voiceNote?: MaestroVoiceNote;
}

/**
 * Consumes inbound updates from the central Maestro bots (Telegram + WhatsApp).
 * Linking, headless runs, questions/confirm and `/switch` are channel-agnostic;
 * only the transport (how a message/choice is sent and parsed) differs per
 * channel. Unlinked senders get a "connect first" nudge (no run billed).
 */
@Processor(QUEUES.MAESTRO_BRIDGE)
export class MaestroBridgeProcessor extends WorkerHost {
  private readonly logger = new Logger(MaestroBridgeProcessor.name);

  constructor(
    private readonly links: BridgeLinkService,
    private readonly maestro: MaestroService,
    private readonly telegram: TelegramService,
    private readonly whatsapp: WhatsAppService,
    private readonly workspaces: WorkspaceService,
    private readonly events: AnalyticsEventEmitter,
    private readonly config: ConfigService,
    // Last on purpose: positional fakes in older specs keep their slots.
    private readonly launch: MaestroLaunch,
    // After `launch` for the same reason. Only read to resolve a sender's
    // email for the tester list while Maestro is OFF globally.
    private readonly users: UsersService,
    // After `users` for the same reason. @Optional so the older positional
    // specs still build; MaestroModule always provides it (pinned by
    // maestro-bridge-wiring.spec.ts).
    @Optional() private readonly waAgent?: WhatsAppAgentTransport,
  ) {
    super();
  }

  async process(
    job: Job<
      | {
          channel?: 'telegram' | 'whatsapp';
          update?: Record<string, unknown>;
          payload?: Record<string, unknown>;
        }
      | WhatsAppAgentJobData
    >,
  ): Promise<void> {
    if (job.data.channel === 'whatsapp-agent') {
      // Its own launch gate, per user, once the connection is resolved: the
      // job carries no sender a token or a phone id could name.
      await this.handleWhatsAppAgent(job.data);
      return;
    }
    const data = job.data;
    const channel = data.channel ?? 'telegram';
    if (
      !this.launch.isEnabled() &&
      !(await this.sendersAreTesters(channel, data))
    ) {
      await this.answerComingSoon(channel, data);
      return;
    }
    if (channel === 'whatsapp') {
      await this.handleWhatsApp(data.payload ?? {});
      return;
    }
    await this.handleTelegram(data.update ?? {});
  }

  // ==========================================================================
  // Launch gate (MAESTRO_ENABLED is not 'true')
  // ==========================================================================

  /**
   * While Maestro is OFF globally, a job still runs normally when EVERY sender
   * in it is a listed tester (`MAESTRO_TESTER_EMAILS`). The sender is resolved
   * the way the live path would: a connect command by its token's user, any
   * other message (or button tap) by the linked identity. Unknown, unlinked or
   * an invalid token -> false -> the coming-soon reply, exactly as before.
   *
   * No tester listed -> false without touching the DB, so the OFF path keeps
   * its "no DB read at all" property. Never throws: a failed lookup is a
   * non-tester, so this cannot turn one message into a BullMQ retry.
   */
  private async sendersAreTesters(
    channel: 'telegram' | 'whatsapp',
    data: {
      update?: Record<string, unknown>;
      payload?: Record<string, unknown>;
    },
  ): Promise<boolean> {
    if (!this.launch.hasTesters()) return false;
    try {
      const senders = this.bridgeSenders(channel, data);
      if (senders.length === 0) return false;
      const checked = new Map<string, boolean>();
      for (const sender of senders) {
        const userId = await this.resolveSenderUserId(channel, sender);
        if (!userId) return false;
        let ok = checked.get(userId);
        if (ok === undefined) {
          const user = await this.users.findOne(userId);
          ok = this.launch.isEnabledFor(user.email);
          checked.set(userId, ok);
        }
        if (!ok) return false;
      }
      return true;
    } catch (err) {
      this.logger.warn(
        `bridge tester check failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    }
  }

  /**
   * Who sent this job, as (external id, text) pairs -- the same messages the
   * coming-soon reply would answer. `text` is null for a Telegram button tap
   * (never a connect command).
   */
  private bridgeSenders(
    channel: 'telegram' | 'whatsapp',
    data: {
      update?: Record<string, unknown>;
      payload?: Record<string, unknown>;
    },
  ): Array<{ externalId: string; text: string | null }> {
    if (channel === 'whatsapp') {
      const pnid = this.config.get<string>('MAESTRO_WHATSAPP_PHONE_NUMBER_ID');
      if (!pnid) return [];
      return parseWhatsAppMessages(data.payload ?? {})
        .filter(
          (m) =>
            m.isText && m.phoneNumberId === pnid && m.fromWaId && m.text.trim(),
        )
        .map((m) => ({ externalId: m.fromWaId, text: m.text.trim() }));
    }
    const update = data.update ?? {};
    const callback = update.callback_query as TelegramCallbackQuery | undefined;
    if (callback) {
      if (!callback.from?.id || !callback.message?.chat?.id) return [];
      return [{ externalId: String(callback.from.id), text: null }];
    }
    const msg = (update.message ?? null) as TelegramMessage | null;
    if (!msg?.chat?.id || !msg.from?.id) return [];
    const text = String(msg.text ?? '').trim();
    if (!text) return [];
    return [{ externalId: String(msg.from.id), text }];
  }

  /** The Schedura user behind one sender, or null when there is none. */
  private async resolveSenderUserId(
    channel: 'telegram' | 'whatsapp',
    sender: { externalId: string; text: string | null },
  ): Promise<string | null> {
    const token =
      sender.text !== null ? this.parseConnectToken(sender.text) : null;
    if (token !== null) {
      // A connect command is judged by the account it would link, not by
      // whoever this identity is linked to now.
      return token ? (this.links.verifyLinkToken(token)?.userId ?? null) : null;
    }
    const link = await this.links.findLink(channel, sender.externalId);
    return link?.userId ?? null;
  }

  /**
   * While Maestro is OFF (and the senders are not all testers -- see
   * `sendersAreTesters`) the bridge answers every inbound message with ONE
   * fixed line and does nothing else: no agent turn, no conversation, no link
   * (a `/start <token>` is answered the same way, so nobody is half-linked to
   * an assistant that cannot answer), no DB read at all.
   *
   * "Once per message" rides on the existing enqueue dedup: both webhook doors
   * key the job on Telegram's `update_id` / WhatsApp's message id, so a
   * replayed delivery never becomes a second job. This method then never
   * throws -- a send that fails is logged, not rethrown -- so the job's
   * `attempts: 2` cannot turn one message into two replies either.
   */
  private async answerComingSoon(
    channel: 'telegram' | 'whatsapp',
    data: {
      update?: Record<string, unknown>;
      payload?: Record<string, unknown>;
    },
  ): Promise<void> {
    const text = MAESTRO_BRIDGE_COMING_SOON_TEXT;
    const sendSafely = async (send: () => Promise<void>) => {
      try {
        await send();
      } catch (err) {
        this.logger.warn(
          `bridge coming-soon reply failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    };

    if (channel === 'whatsapp') {
      const pnid = this.config.get<string>('MAESTRO_WHATSAPP_PHONE_NUMBER_ID');
      if (!pnid) return; // bridge not configured
      // Same filter as the live path: only text sent to OUR number.
      const messages = parseWhatsAppMessages(data.payload ?? {}).filter(
        (m) =>
          m.isText && m.phoneNumberId === pnid && m.fromWaId && m.text.trim(),
      );
      for (const m of messages) {
        await sendSafely(() => this.whatsappReplier(m.fromWaId).sendText(text));
      }
      return;
    }

    const update = data.update ?? {};
    const callback = update.callback_query as TelegramCallbackQuery | undefined;
    if (callback) {
      // Stop the client's spinner on a stale button from before the switch.
      await this.tg()
        .answerCallbackQuery(callback.id)
        .catch(() => undefined);
      const chatId = callback.message?.chat?.id;
      if (!chatId || !callback.from?.id) return;
      await sendSafely(() => this.telegramReplier(chatId).sendText(text));
      return;
    }
    const msg = (update.message ?? null) as TelegramMessage | null;
    if (!msg?.chat?.id || !msg.from?.id) return;
    if (!String(msg.text ?? '').trim()) return;
    const chatId = msg.chat.id;
    await sendSafely(() => this.telegramReplier(chatId).sendText(text));
  }

  // ==========================================================================
  // Telegram transport
  // ==========================================================================

  /** Central-bot client (its own token; falls back to the env default bot). */
  private tg() {
    return this.telegram.forToken(
      this.config.get<string>('MAESTRO_TELEGRAM_BOT_TOKEN') || undefined,
    );
  }

  private telegramReplier(chatId: number): BridgeReplier {
    const tg = this.tg();
    return {
      sendText: async (text) => {
        await tg.sendMessage(chatId, text);
      },
      sendChoices: async (prompt, labels) => {
        await tg.sendMessage(chatId, prompt, {
          replyMarkup: {
            inline_keyboard: labels.map((l, i) => [
              { text: l, callback_data: `p:${i}` },
            ]),
          },
        });
      },
    };
  }

  private async handleTelegram(update: Record<string, unknown>): Promise<void> {
    const callback = update.callback_query as TelegramCallbackQuery | undefined;
    if (callback) {
      await this.handleTelegramCallback(callback);
      return;
    }

    const msg = (update.message ?? null) as TelegramMessage | null;
    if (!msg?.chat?.id || !msg.from?.id) return;
    const chatId = msg.chat.id;
    const fromId = String(msg.from.id);
    const text = String(msg.text ?? '').trim();
    if (!text) return;
    const replier = this.telegramReplier(chatId);

    const tgToken = this.parseConnectToken(text);
    if (tgToken !== null) {
      await this.linkAccount(
        replier,
        'telegram',
        fromId,
        tgToken,
        this.telegramName(msg.from),
      );
      return;
    }

    const link = await this.links.findLink('telegram', fromId);
    if (!link) {
      await replier.sendText(this.connectNudge());
      return;
    }
    if (text === '/switch') {
      await this.showWorkspaceSwitch(replier, link);
      return;
    }
    if (text === '/new') {
      await this.startNewSession(replier, link);
      return;
    }
    // A typed "yes"/"no" answers an open typed-yes confirm card. Other pending
    // kinds are answered by a tap only, as before.
    const pending = (link.metadata as { pending?: PendingChoice }).pending;
    if (pending?.kind === 'approval') {
      const index = this.resolveChoice(pending, text);
      if (index !== null) {
        await this.applyChoice(replier, link, pending, index, 'telegram');
        return;
      }
      // Something else — the buttons go stale; the card stays open on web.
      await this.links.setPending(link.id, null);
    }
    await this.safeRun(replier, link, text, 'telegram');
  }

  private async handleTelegramCallback(
    cb: TelegramCallbackQuery,
  ): Promise<void> {
    await this.tg()
      .answerCallbackQuery(cb.id)
      .catch(() => undefined);
    const fromId = String(cb.from?.id ?? '');
    const chatId = cb.message?.chat?.id;
    if (!fromId || !chatId) return;
    const link = await this.links.findLink('telegram', fromId);
    if (!link) return;

    const pending = (link.metadata as { pending?: PendingChoice }).pending;
    const match = /^p:(\d+)$/.exec(String(cb.data ?? ''));
    if (!pending || !match) return; // stale tap — ignore
    const index = Number(match[1]);
    if (index < 0 || index >= pending.items.length) return;
    await this.applyChoice(
      this.telegramReplier(chatId),
      link,
      pending,
      index,
      'telegram',
    );
  }

  private telegramName(from: TelegramFrom): string {
    return (
      [from.first_name, from.last_name].filter(Boolean).join(' ') ||
      from.username ||
      'Telegram user'
    );
  }

  // ==========================================================================
  // WhatsApp transport
  // ==========================================================================

  private whatsappReplier(waId: string): BridgeReplier {
    const token = this.config.get<string>('MAESTRO_WHATSAPP_TOKEN') || '';
    const pnid =
      this.config.get<string>('MAESTRO_WHATSAPP_PHONE_NUMBER_ID') || '';
    const send = (text: string) =>
      this.whatsapp.sendText(token, pnid, waId, text);
    return {
      sendText: async (text) => {
        await send(text);
      },
      sendChoices: async (prompt, labels) => {
        const list = labels.map((l, i) => `${i + 1}. ${l}`).join('\n');
        await send(`${prompt}\n\n${list}\n\nReply with the number.`);
      },
    };
  }

  private async handleWhatsApp(
    payload: Record<string, unknown>,
  ): Promise<void> {
    const pnid = this.config.get<string>('MAESTRO_WHATSAPP_PHONE_NUMBER_ID');
    if (!pnid) return; // bridge not configured
    const messages = parseWhatsAppMessages(payload).filter(
      (m) => m.isText && m.phoneNumberId === pnid && m.fromWaId,
    );
    for (const m of messages) {
      try {
        await this.handleWhatsAppMessage(
          m.fromWaId,
          m.text.trim(),
          m.authorName,
        );
      } catch (err) {
        this.logger.error(
          `whatsapp bridge failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  private async handleWhatsAppMessage(
    waId: string,
    text: string,
    authorName?: string,
  ): Promise<void> {
    const replier = this.whatsappReplier(waId);
    if (!text) return;

    const waToken = this.parseConnectToken(text);
    if (waToken !== null) {
      await this.linkAccount(
        replier,
        'whatsapp',
        waId,
        waToken,
        authorName || 'WhatsApp user',
      );
      return;
    }

    const link = await this.links.findLink('whatsapp', waId);
    if (!link) {
      await replier.sendText(this.connectNudge());
      return;
    }
    if (text === '/switch') {
      await this.showWorkspaceSwitch(replier, link);
      return;
    }
    if (text === '/new') {
      await this.startNewSession(replier, link);
      return;
    }

    // If a choice is pending, try to resolve the reply (number or label).
    const pending = (link.metadata as { pending?: PendingChoice }).pending;
    if (pending) {
      const index = this.resolveChoice(pending, text);
      if (index !== null) {
        await this.applyChoice(replier, link, pending, index, 'whatsapp');
        return;
      }
      // Not a choice — fall through and treat as a fresh message.
      await this.links.setPending(link.id, null);
    }
    await this.safeRun(replier, link, text, 'whatsapp');
  }

  // ==========================================================================
  // WhatsApp agent transport (WhatsApp Agent Platform, "Third-Party Agents")
  // ==========================================================================

  /**
   * One inbound message from the user's own WhatsApp agent, already polled
   * and deduplicated by AgentPollerSupervisor. The key in Schedura binds the
   * account, so there is no connect command: the first message is the hello.
   *
   * Order: resolve the connection (drop if gone) -> launch gate for THIS
   * user (coming-soon line, nothing written) -> remember the creator's latest
   * id -> welcome on the first hello -> read receipt + typing -> text: the
   * same commands, choices and turn as the other transports; media: fetched
   * and stored first (an image/PDF is read by the model like a web
   * attachment, a voice note becomes the text, anything else is named to it
   * by URL), then one turn per message. Reported as `'whatsapp'` so the web
   * chat shows the WhatsApp source.
   *
   * Errors before any send propagate (BullMQ retries the job); after that,
   * the transport's sends never throw and the rest is caught here, so a retry
   * can never answer the same message twice.
   */
  private async handleWhatsAppAgent(data: WhatsAppAgentJobData): Promise<void> {
    if (!this.waAgent) {
      this.logger.error(
        'whatsapp-agent job but no WhatsAppAgentTransport wired',
      );
      return;
    }
    const msg = data.message;
    if (msg.type === 'reaction') {
      // Receive-only, nothing to answer (§2).
      this.logger.debug(`whatsapp agent ${data.agentRowId}: reaction ignored`);
      return;
    }
    const ctx = await this.waAgent.open(data);
    if (!ctx) return;
    if (!this.launch.isEnabledFor(ctx.email)) {
      await this.waAgent.replier(ctx).sendText(MAESTRO_BRIDGE_COMING_SOON_TEXT);
      return;
    }
    const firstHello = await this.waAgent.recordInbound(ctx, data);
    try {
      if (firstHello)
        await this.waAgent.replier(ctx).sendText(BRIDGE_WELCOME_TEXT);
      const media = parseInboundMedia(msg);
      if (msg.type !== 'text' && !media) {
        await this.waAgent.markRead(ctx, msg.id);
        await this.waAgent.replier(ctx).sendText(WA_AGENT_UNSUPPORTED_REPLY);
        return;
      }
      const text = media ? '' : String(msg.text?.body ?? '').trim();
      if (!media && !text) return;

      // Typing from now: a file is fetched (and a voice note transcribed)
      // before the turn even starts. Stopped by the first send, or below.
      const typing = this.waAgent.startTyping(ctx, msg.id);
      const replier = this.waAgent.replier(ctx, typing);
      try {
        if (!media) {
          await this.handleBridgeText(replier, ctx.link, text, 'whatsapp');
          return;
        }
        const ingested = await this.waAgent.ingestMedia(ctx, media);
        if (ingested.status === 'refused') {
          await replier.sendText(ingested.reply);
          return;
        }
        // A file or a voice note is always a fresh message: it never answers
        // a pending numbered choice or confirm card (a mis-heard "yes" must
        // not approve anything), so an open one goes stale here.
        const pending = (ctx.link.metadata as { pending?: PendingChoice })
          .pending;
        if (pending) await this.links.setPending(ctx.link.id, null);
        await this.safeRun(
          replier,
          ctx.link,
          ingested.text,
          'whatsapp',
          undefined,
          ingested.status === 'voice'
            ? { voiceNote: ingested.voiceNote }
            : { attachments: [ingested.attachment] },
        );
      } finally {
        typing.stop();
      }
    } catch (err) {
      this.logger.error(
        `whatsapp agent bridge failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * Commands, a pending typed choice, or a turn -- for transports where a
   * choice comes back as typed text (numbered list), not a button tap.
   */
  private async handleBridgeText(
    replier: BridgeReplier,
    link: MaestroChannelLink,
    text: string,
    channel: 'telegram' | 'whatsapp',
  ): Promise<void> {
    if (text === '/switch') {
      await this.showWorkspaceSwitch(replier, link);
      return;
    }
    if (text === '/new') {
      await this.startNewSession(replier, link);
      return;
    }
    const pending = (link.metadata as { pending?: PendingChoice }).pending;
    if (pending) {
      const index = this.resolveChoice(pending, text);
      if (index !== null) {
        await this.applyChoice(replier, link, pending, index, channel);
        return;
      }
      // Not a choice — fall through and treat as a fresh message.
      await this.links.setPending(link.id, null);
    }
    await this.safeRun(replier, link, text, channel);
  }

  /**
   * Map a free-text reply onto a pending choice index, or null. A confirm card
   * also takes a plain "yes"/"y"/"haan"/"ha" or "no"/"cancel"/"nahi".
   */
  private resolveChoice(pending: PendingChoice, text: string): number | null {
    const t = text.trim().toLowerCase();
    const num = Number(t);
    if (Number.isInteger(num) && num >= 1 && num <= pending.items.length) {
      return num - 1;
    }
    const byLabel = pending.labels.findIndex((l) => l.toLowerCase() === t);
    if (byLabel >= 0) return byLabel;
    if (pending.kind !== 'approval') return null;
    const word = t.replace(/[\s.!]+$/, '');
    const yes = pending.yesLabel ?? pending.items[0];
    if (APPROVE_WORDS.has(word)) {
      const i = pending.items.indexOf(yes);
      return i >= 0 ? i : null;
    }
    if (DECLINE_WORDS.has(word)) {
      const i = pending.items.findIndex((it) => it !== yes);
      return i >= 0 ? i : null;
    }
    return null;
  }

  // ==========================================================================
  // Channel-agnostic core
  // ==========================================================================

  /**
   * Recognise a connect command on EITHER channel so both feel the same:
   * `/start`, `/connect`, or the bare `start`/`connect` keyword, optionally
   * followed by the signed link token. Telegram's deep link fires `/start
   * <token>` natively; WhatsApp's prefills `/connect <token>`. Returns the token
   * (possibly empty → treated as expired) or null when it isn't a connect
   * command. The token must be a single non-space run, so a normal sentence like
   * "connect my instagram account" is NOT mistaken for a connect command.
   */
  private parseConnectToken(text: string): string | null {
    const m = /^\/?(?:start|connect)(?:\s+(\S+))?\s*$/i.exec(text.trim());
    if (!m) return null;
    return (m[1] ?? '').trim();
  }

  private connectNudge(): string {
    const app =
      this.config.get<string>('APP_URL') ||
      this.config.get<string>('FRONTEND_URL') ||
      '';
    return `You're not connected yet. Open Schedura → Maestro → Connect${
      app ? ` (${app})` : ''
    } to link your account.`;
  }

  /** Verify a connect token and bind this external identity to the account. */
  private async linkAccount(
    replier: BridgeReplier,
    channel: 'telegram' | 'whatsapp',
    externalId: string,
    token: string,
    displayName: string,
  ): Promise<void> {
    const verified = token ? this.links.verifyLinkToken(token) : null;
    if (!verified) {
      await replier.sendText(
        'That connect link has expired. Open Schedura → Maestro → Connect to get a fresh link.',
      );
      return;
    }
    await this.links.upsertLink({
      userId: verified.userId,
      channel,
      externalId,
      displayName,
      defaultWorkspaceId: verified.workspaceId,
    });
    await replier.sendText(BRIDGE_WELCOME_TEXT);
  }

  private async safeRun(
    replier: BridgeReplier,
    link: MaestroChannelLink,
    message: string,
    channel: 'telegram' | 'whatsapp',
    answer?: BridgeApproval,
    extras?: BridgeTurnExtras,
  ): Promise<void> {
    try {
      await this.runAndReply(replier, link, message, channel, answer, extras);
    } catch (err) {
      this.logger.error(
        `bridge run failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      await replier.sendText(
        'Sorry — something went wrong on my end. Try again in a moment.',
      );
    }
  }

  /** Ensure a conversation, run a headless turn, render the result. */
  private async runAndReply(
    replier: BridgeReplier,
    link: MaestroChannelLink,
    message: string,
    channel: 'telegram' | 'whatsapp',
    answer?: BridgeApproval,
    extras?: BridgeTurnExtras,
  ): Promise<void> {
    // One shared thread per (user, workspace) — every linked number/channel for
    // this workspace continues the same conversation, until it goes idle past
    // SESSION_GAP_MS (then the next message rolls a fresh session).
    const existing = await this.links.getThread(
      link.userId,
      link.defaultWorkspaceId,
    );
    let conversationId: string;
    if (answer?.conversationId) {
      // An approval goes to the conversation holding its card, even if the
      // thread has rolled since — the server only resolves it there.
      conversationId = answer.conversationId;
      if (existing?.conversationId === conversationId) {
        await this.links.touchThread(link.userId, link.defaultWorkspaceId);
      }
    } else if (
      existing &&
      Date.now() - existing.updatedAt.getTime() < SESSION_GAP_MS
    ) {
      conversationId = existing.conversationId;
      await this.links.touchThread(link.userId, link.defaultWorkspaceId);
    } else {
      const conv = await this.maestro.createConversation(
        link.userId,
        link.defaultWorkspaceId,
      );
      conversationId = conv.id;
      await this.links.setThreadConversation(
        link.userId,
        link.defaultWorkspaceId,
        conversationId,
      );
    }
    // Push an open Maestro panel two live nudges: `inbound` the moment the user's
    // message is persisted (panel shows the bubble + a thinking placeholder right
    // away, not after the model finishes), and `reply` once the answer lands
    // (panel re-syncs from the DB, swapping the placeholder for the real reply).
    const nudge = (phase: 'inbound' | 'reply', text?: string) =>
      this.events.emit(link.defaultWorkspaceId, 'maestro.bridge.message', {
        workspaceId: link.defaultWorkspaceId,
        conversationId,
        channel,
        phase,
        ...(text ? { text } : {}),
      });

    const result = await this.maestro.runHeadlessTurn({
      conversationId,
      userId: link.userId,
      message,
      confirmBeforeSend: true,
      sourceChannel: channel,
      onUserMessagePersisted: () => nudge('inbound', message),
      ...(answer ? { approval: answer.approval } : {}),
      ...(extras?.attachments?.length
        ? { attachments: extras.attachments }
        : {}),
      ...(extras?.voiceNote ? { voiceNote: extras.voiceNote } : {}),
    });
    await this.renderResult(replier, link, result, conversationId);
    nudge('reply');
  }

  /** Send text + media previews, and render any question as a choice prompt. */
  private async renderResult(
    replier: BridgeReplier,
    link: MaestroChannelLink,
    result: HeadlessTurnResult,
    conversationId: string,
  ): Promise<void> {
    let sent = false;
    if (result.text) {
      await replier.sendText(result.text);
      sent = true;
    }
    if (result.media?.length) {
      if (replier.sendMedia) {
        await replier.sendMedia(result.media);
      } else {
        for (const m of result.media) {
          await replier.sendText(m.url);
        }
      }
      sent = true;
    }

    const question = result.question?.questions[0];
    if (result.confirm) {
      const shown = await this.renderConfirm(
        replier,
        link,
        result.confirm,
        question,
        conversationId,
      );
      if (shown) {
        sent = true;
      }
    } else if (question && question.options.length) {
      await this.links.setPending(link.id, {
        kind: 'question',
        items: question.options,
        labels: question.options,
      });
      await replier.sendChoices(question.question, question.options);
      sent = true;
      if ((result.question?.questions.length ?? 0) > 1) {
        this.logger.warn(
          `bridge: ${result.question?.questions.length} questions; rendered first only`,
        );
      }
    } else {
      await this.links.setPending(link.id, null);
    }

    if (!sent) await replier.sendText('…');
  }

  /**
   * A confirm card. A typed-yes card offers its options and records a pending
   * approval; any other card says it is approved in the web app and offers
   * nothing to tap — but is still recorded (flagged web-only) so a typed
   * "no" can cancel it from here. Returns whether anything was sent.
   */
  private async renderConfirm(
    replier: BridgeReplier,
    link: MaestroChannelLink,
    confirm: HeadlessConfirm,
    question: HeadlessQuestionItem | undefined,
    conversationId: string,
  ): Promise<boolean> {
    if (!confirm.messageId || !question) {
      // The turn failed before the card was saved: nothing to approve.
      await this.links.setPending(link.id, null);
      return false;
    }
    if (
      confirm.approval === 'typed-yes' &&
      question.options.includes(confirm.yesLabel)
    ) {
      await this.links.setPending(link.id, {
        kind: 'approval',
        items: question.options,
        labels: question.options,
        messageId: confirm.messageId,
        conversationId,
        yesLabel: confirm.yesLabel,
        approval: 'typed-yes',
      });
      await replier.sendChoices(question.question, question.options);
      return true;
    }
    await this.links.setPending(link.id, {
      kind: 'approval',
      items: question.options,
      labels: question.options,
      messageId: confirm.messageId,
      conversationId,
      yesLabel: confirm.yesLabel,
      approval: 'web-only',
    });
    await replier.sendText(
      question.question
        ? `${question.question}\n\n${BRIDGE_WEB_APPROVAL_TEXT}`
        : BRIDGE_WEB_APPROVAL_TEXT,
    );
    return true;
  }

  /** Resolve a tapped/typed choice: switch workspace, or feed the option back. */
  private async applyChoice(
    replier: BridgeReplier,
    link: MaestroChannelLink,
    pending: PendingChoice,
    index: number,
    channel: 'telegram' | 'whatsapp',
  ): Promise<void> {
    const value = pending.items[index];
    const label = pending.labels[index] ?? value;
    if (
      pending.kind === 'approval' &&
      pending.approval !== 'typed-yes' &&
      value === (pending.yesLabel ?? pending.items[0])
    ) {
      // A web-only card is never released from a bridge. It stays pending
      // (a "no" may still cancel it) and the panel is where it is approved.
      await replier.sendText(BRIDGE_WEB_APPROVAL_TEXT);
      return;
    }
    await this.links.setPending(link.id, null);

    if (pending.kind === 'workspace') {
      await this.links.setDefaultWorkspace(link.id, value);
      // No conversation reset needed — each workspace resolves its own shared
      // thread on the next message.
      await replier.sendText(`✅ Switched to ${label}. Send me anything.`);
      return;
    }

    if (pending.kind === 'approval' && pending.messageId) {
      // The server resolves the card (runs the stored action, or closes it on
      // a decline). A stale/replayed card falls through to a normal turn
      // inside streamMessage; the pending was cleared above either way.
      await this.safeRun(replier, link, label, channel, {
        approval: { messageId: pending.messageId, option: value },
        conversationId: pending.conversationId,
      });
      return;
    }

    // ask_user question — feed the chosen option back as the next turn (history
    // carries the ask).
    await this.safeRun(replier, link, value, channel);
  }

  /** Roll a fresh session — the next message starts a new conversation. */
  private async startNewSession(
    replier: BridgeReplier,
    link: MaestroChannelLink,
  ): Promise<void> {
    await this.links.resetThread(link.userId, link.defaultWorkspaceId);
    await replier.sendText(
      '🆕 Started a fresh session. Your previous chat is saved in Schedura.',
    );
  }

  /** Offer the user's workspaces as a choice to pick the active one. */
  private async showWorkspaceSwitch(
    replier: BridgeReplier,
    link: MaestroChannelLink,
  ): Promise<void> {
    const spaces = await this.workspaces.findAllByUser(link.userId);
    if (!spaces.length) {
      await replier.sendText('No workspaces found on your account.');
      return;
    }
    const items = spaces.map((s) => s.id);
    const labels = spaces.map((s) => s.name || 'Workspace');
    await this.links.setPending(link.id, { kind: 'workspace', items, labels });
    await replier.sendChoices('Which workspace should I act on?', labels);
  }
}
