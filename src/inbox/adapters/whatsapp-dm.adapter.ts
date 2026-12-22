import { Injectable } from '@nestjs/common';
import { WhatsAppService } from '../../channels/services/whatsapp.service';
import { VoiceNoteService } from '../../media/voice-note.service';
import type {
  PlatformDmAdapter,
  ResolvedChannel,
  DmConversationSummary,
  FetchedDm,
  CreatedDm,
  DmAttachmentInput,
  DmSendOptions,
} from './inbox-adapter.interface';
import { dmCardText, type DmCard } from '../lib/dm-card';

const WINDOW_MS = 24 * 60 * 60 * 1000;

/** The reply argument, present only when there is one: calls without a reply stay as before. */
const contextArg = (id?: string): [] | [string] => (id ? [id] : []);

@Injectable()
export class WhatsAppDmAdapter implements PlatformDmAdapter {
  readonly platform = 'whatsapp' as const;

  constructor(
    private readonly whatsapp: WhatsAppService,
    private readonly voiceNotes: VoiceNoteService,
  ) {}

  /** No read API — WhatsApp history is delivered by webhook only. */
  async listConversations(
    _channel: ResolvedChannel,
    _since?: Date,
  ): Promise<DmConversationSummary[]> {
    return [];
  }

  /** No read API — see listConversations. */
  async fetchConversationMessages(
    _channel: ResolvedChannel,
    _conversationId: string,
    _since?: Date,
  ): Promise<FetchedDm[]> {
    return [];
  }

  async sendDm(
    channel: ResolvedChannel,
    conversationId: string,
    text: string,
    opts?: DmSendOptions,
  ): Promise<CreatedDm> {
    const phoneNumberId = String(
      channel.metadata?.phoneNumberId ?? channel.platformAccountId,
    );
    const toWaId = conversationId.slice(conversationId.lastIndexOf(':') + 1);
    const { messageId } = await this.whatsapp.sendText(
      channel.accessToken,
      phoneNumberId,
      toWaId,
      text,
      ...contextArg(opts?.replyToPlatformId),
    );
    return {
      conversationId,
      platformItemId: messageId,
      text,
      platformCreatedAt: new Date(),
    };
  }

  /**
   * Send media replies by public R2 link. Captions are valid only on
   * image/video/document — the reply text rides on the first such attachment;
   * if none qualifies (e.g. a lone voice note) the text is sent separately.
   * A reply quotes from the first media message only; the later media and a
   * separate text are not replies.
   */
  async sendDmWithAttachments(
    channel: ResolvedChannel,
    conversationId: string,
    text: string,
    attachments: DmAttachmentInput[],
    opts?: DmSendOptions,
  ): Promise<CreatedDm> {
    if (attachments.length === 0) {
      return this.sendDm(channel, conversationId, text, opts);
    }
    const phoneNumberId = String(
      channel.metadata?.phoneNumberId ?? channel.platformAccountId,
    );
    const toWaId = conversationId.slice(conversationId.lastIndexOf(':') + 1);

    const toWaType = (
      k: DmAttachmentInput['kind'],
    ): 'image' | 'audio' | 'video' | 'document' =>
      k === 'image'
        ? 'image'
        : k === 'video'
          ? 'video'
          : k === 'voice' || k === 'audio'
            ? 'audio'
            : 'document';

    const captionIdx = attachments.findIndex(
      (a) => a.kind === 'image' || a.kind === 'video' || a.kind === 'file',
    );

    // A voice note goes as WhatsApp's own voice note, which takes mono
    // Ogg/Opus only. Every one is converted before anything is sent, so a
    // recording that cannot be converted sends nothing at all.
    const links = await Promise.all(
      attachments.map((a) =>
        a.kind === 'voice'
          ? this.voiceNotes.ensureOggUrl(a.url)
          : Promise.resolve(a.url),
      ),
    );

    const sentIds: string[] = [];
    for (let i = 0; i < attachments.length; i++) {
      const att = attachments[i];
      // The customer sees this name on the document; the R2 key is only a
      // fallback for sends stored before the original name was kept.
      const filename =
        att.name ||
        decodeURIComponent(att.url.split('/').pop() ?? 'attachment');
      const { messageId } = await this.whatsapp.sendMedia(
        channel.accessToken,
        phoneNumberId,
        toWaId,
        {
          type: toWaType(att.kind),
          link: links[i],
          caption: i === captionIdx && text ? text : undefined,
          filename: att.kind === 'file' ? filename : undefined,
          ...(att.kind === 'voice' ? { voice: true } : {}),
        },
        ...contextArg(i === 0 ? opts?.replyToPlatformId : undefined),
      );
      sentIds.push(messageId);
    }

    if (text && captionIdx === -1) {
      const { messageId } = await this.whatsapp.sendText(
        channel.accessToken,
        phoneNumberId,
        toWaId,
        text,
      );
      sentIds.push(messageId);
    }

    // Stored under the last wamid, as before; the earlier ones are aliases.
    const aliases = sentIds.slice(0, -1);
    return {
      conversationId,
      platformItemId: sentIds[sentIds.length - 1] ?? '',
      text,
      platformCreatedAt: new Date(),
      ...(aliases.length > 0 ? { platformAliasIds: aliases } : {}),
    };
  }

  /**
   * Send a contact card or a location pin. Like any send it is valid only
   * inside the 24-hour window, and a reply quotes the chosen message.
   */
  async sendDmCard(
    channel: ResolvedChannel,
    conversationId: string,
    card: DmCard,
    opts?: DmSendOptions,
  ): Promise<CreatedDm> {
    const phoneNumberId = String(
      channel.metadata?.phoneNumberId ?? channel.platformAccountId,
    );
    const toWaId = conversationId.slice(conversationId.lastIndexOf(':') + 1);
    const reply = contextArg(opts?.replyToPlatformId);
    const { messageId } =
      'contact' in card
        ? await this.whatsapp.sendContacts(
            channel.accessToken,
            phoneNumberId,
            toWaId,
            card.contact,
            ...reply,
          )
        : await this.whatsapp.sendLocation(
            channel.accessToken,
            phoneNumberId,
            toWaId,
            card.location,
            ...reply,
          );
    return {
      conversationId,
      platformItemId: messageId,
      text: dmCardText(card),
      platformCreatedAt: new Date(),
    };
  }

  /**
   * Send an approved template. Valid outside the 24-hour window — this is what
   * reopens a conversation the customer has gone quiet on.
   */
  async sendTemplateDm(
    channel: ResolvedChannel,
    conversationId: string,
    name: string,
    language: string,
    components?: Array<Record<string, any>>,
    renderedText?: string,
  ): Promise<CreatedDm> {
    const phoneNumberId = String(
      channel.metadata?.phoneNumberId ?? channel.platformAccountId,
    );
    const toWaId = conversationId.slice(conversationId.lastIndexOf(':') + 1);
    const { messageId, waId } = await this.whatsapp.sendTemplate(
      channel.accessToken,
      phoneNumberId,
      toWaId,
      name,
      language,
      components,
    );
    // Meta's canonical wa_id wins over the digits we typed, so the thread the
    // customer's replies land in is the one this message is stored under. Only
    // for a number typed as digits: a BSUID-typed key (US.…) keeps its id, a
    // phone number must not replace it.
    const canonicalConversationId =
      waId && waId !== toWaId && /^\d+$/.test(toWaId)
        ? `${phoneNumberId}:${waId}`
        : conversationId;
    return {
      conversationId: canonicalConversationId,
      platformItemId: messageId,
      text: renderedText ?? `[template] ${name}`,
      platformCreatedAt: new Date(),
    };
  }

  /**
   * React to the customer's message, or remove ours (`emoji: null`). Removal
   * sends an empty emoji: the reaction-messages page names no other way, and
   * an inbound removal arrives the same way (the emoji omitted).
   * https://developers.facebook.com/docs/whatsapp/cloud-api/messages/reaction-messages
   */
  async reactToDm(
    channel: ResolvedChannel,
    conversationId: string,
    platformItemId: string,
    emoji: string | null,
  ): Promise<void> {
    const phoneNumberId = String(
      channel.metadata?.phoneNumberId ?? channel.platformAccountId,
    );
    const toWaId = conversationId.slice(conversationId.lastIndexOf(':') + 1);
    await this.whatsapp.sendReaction(
      channel.accessToken,
      phoneNumberId,
      toWaId,
      platformItemId,
      emoji ?? '',
    );
  }

  async getReplyWindowState(
    _channel: ResolvedChannel,
    _conversationId: string,
    lastIncomingAt: Date | null,
  ): Promise<{ canReply: boolean; reason?: string; windowExpiresAt?: Date }> {
    if (!lastIncomingAt) {
      return {
        canReply: false,
        reason:
          'WhatsApp lets you reply only after the customer messages first (24h window).',
      };
    }
    const expires = new Date(lastIncomingAt.getTime() + WINDOW_MS);
    if (Date.now() >= expires.getTime()) {
      return {
        canReply: false,
        reason:
          'The 24-hour reply window has closed. Send an approved template to reopen the conversation.',
        windowExpiresAt: expires,
      };
    }
    return { canReply: true, windowExpiresAt: expires };
  }
}
