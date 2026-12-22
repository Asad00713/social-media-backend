import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fetchPublicMedia } from '../../common/net/public-fetch';
import { partialSendRefusal } from '../../common/net/attachment-refusal';
import { TelegramService } from '../../channels/services/telegram.service';
import { VoiceNoteService } from '../../media/voice-note.service';
import type {
  PlatformDmAdapter,
  ResolvedChannel,
  FetchedDm,
  CreatedDm,
  DmConversationSummary,
} from './inbox-adapter.interface';
import type {
  DmAttachmentInput,
  DmSendOptions,
} from './inbox-adapter.interface';
import type {
  TgMediaSendOptions,
  TgMessage,
} from '../../channels/services/telegram.service';
import {
  dmCardText,
  splitContactName,
  type ContactCard,
  type DmCard,
} from '../lib/dm-card';
import {
  parseTelegramItemId,
  telegramItemId,
  telegramMessageId,
} from '../lib/telegram-item-id';

/** sendContact's `vcard`: "0-2048 bytes". */
const VCARD_MAX_BYTES = 2048;

/** A vCard 3.0 text value: backslash, comma, semicolon and newlines escaped (RFC 2426 §4). */
function vcardText(v: string): string {
  return v
    .replace(/\\/g, '\\\\')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
    .replace(/\r\n|\r|\n/g, '\\n');
}

/**
 * The whole card as a vCard 3.0 for sendContact, so the customer gets every
 * phone and email we store, not only the first phone. Over Telegram's 2048
 * bytes, phones / emails are dropped from the end until it fits; undefined
 * when even the bare name does not.
 */
export function telegramContactVcard(contact: ContactCard): string | undefined {
  const { first, last } = splitContactName(contact.name);
  const head = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    `N:${vcardText(last ?? '')};${vcardText(first)};;;`,
    `FN:${vcardText(contact.name.trim())}`,
  ];
  const entries = [
    ...contact.phones.map((p) => `TEL;TYPE=CELL:${vcardText(p)}`),
    ...contact.emails.map((e) => `EMAIL;TYPE=INTERNET:${vcardText(e)}`),
  ];
  for (let n = entries.length; n >= 0; n--) {
    const vcard = [...head, ...entries.slice(0, n), 'END:VCARD'].join('\r\n');
    if (Buffer.byteLength(vcard, 'utf8') <= VCARD_MAX_BYTES) return vcard;
  }
  return undefined;
}

/** Coordinates as a venue's address line: "24.8607, 67.0011". */
function coordinatesText(latitude: number, longitude: number): string {
  const round = (n: number) => String(Number(n.toFixed(6)));
  return `${round(latitude)}, ${round(longitude)}`;
}

/**
 * The reply to send in chat `chatId`. The parent is a stored platform id
 * (`chat:message`, or a bare legacy message id); an unreadable one replies to
 * nothing, as before, and one of another chat is a 400 before any call.
 */
function replyOptions(
  chatId: string,
  opts?: DmSendOptions,
): TgMediaSendOptions | null {
  const parent = opts?.replyToPlatformId;
  if (!parent || !parseTelegramItemId(parent)) return null;
  return { replyToMessageId: telegramMessageId(parent, chatId) };
}

/** Telegram DM adapter. Bot API limitations baked in:
 *   - No message-history read. fetchConversationMessages returns []. All
 *     inbox content comes from webhook ingest (TelegramIngestProcessor).
 *   - No reply window — Telegram has none. */
@Injectable()
export class TelegramDmAdapter implements PlatformDmAdapter {
  readonly platform = 'telegram' as const;
  private readonly logger = new Logger(TelegramDmAdapter.name);

  constructor(
    private readonly telegram: TelegramService,
    private readonly voiceNotes: VoiceNoteService,
  ) {}

  async listConversations(): Promise<DmConversationSummary[]> {
    // Telegram conversations are surfaced from webhook ingest (inbox_items),
    // not enumerated here. Bot API has no conversation-list endpoint.
    return [];
  }

  async fetchConversationMessages(): Promise<FetchedDm[]> {
    // Bot API does not expose message history. All ingest happens through the
    // webhook stream.
    return [];
  }

  async sendDm(
    channel: ResolvedChannel,
    conversationId: string,
    text: string,
    opts?: DmSendOptions,
  ): Promise<CreatedDm> {
    const client = this.telegram.forToken(channel.accessToken);
    const reply = replyOptions(conversationId, opts);
    const res = reply
      ? await client.sendMessage(conversationId, text, reply)
      : await client.sendMessage(conversationId, text);
    return {
      conversationId,
      platformItemId: telegramItemId(conversationId, res.message_id),
      text,
      platformCreatedAt: new Date(res.date * 1000),
    };
  }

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
    // A reply quotes from the first upload only; the rest are not replies.
    const reply = replyOptions(conversationId, opts);

    const client = this.telegram.forToken(channel.accessToken);
    // Chat-qualified, like every stored Telegram id: ids repeat across chats.
    const sentIds: string[] = [];
    let lastDate = Math.floor(Date.now() / 1000);
    let successCount = 0;

    // Voice notes are converted to Ogg/Opus before anything is sent, so one
    // that cannot be converted sends nothing at all. They are small; every
    // other file is still fetched one at a time below.
    const voiceNotes = new Map<number, Buffer>();
    for (let i = 0; i < attachments.length; i++) {
      if (attachments[i].kind !== 'voice') continue;
      const recording = await this.download(attachments, i, 0);
      voiceNotes.set(i, await this.voiceNotes.toOggOpus(recording));
    }

    for (let i = 0; i < attachments.length; i++) {
      const att = attachments[i];
      const isLast = i === attachments.length - 1;
      const caption = isLast && text ? text : undefined;

      const buffer =
        voiceNotes.get(i) ??
        (await this.download(attachments, i, successCount));

      // Telegram shows the upload's name on a document. The R2 key is only a
      // fallback for sends stored before the original name was kept.
      const tail = att.url.split('/').pop() ?? 'attachment';
      const filename = att.name || decodeURIComponent(tail);
      const replyArg: [] | [TgMediaSendOptions] =
        i === 0 && reply ? [reply] : [];

      let sent: TgMessage;
      switch (att.kind) {
        case 'image':
          sent = await client.sendPhoto(
            conversationId,
            buffer,
            filename,
            att.contentType,
            caption,
            ...replyArg,
          );
          break;
        case 'voice':
          // Converted above: sendVoice shows the voice bubble only for
          // Ogg/Opus, and the browser records WAV.
          sent = await client.sendVoice(
            conversationId,
            buffer,
            'voice.ogg',
            'audio/ogg',
            caption,
            ...replyArg,
          );
          break;
        case 'audio':
          sent = await client.sendAudio(
            conversationId,
            buffer,
            filename,
            att.contentType,
            caption,
            ...replyArg,
          );
          break;
        case 'video':
          sent = await client.sendVideo(
            conversationId,
            buffer,
            filename,
            att.contentType,
            caption,
            ...replyArg,
          );
          break;
        case 'file':
        default:
          sent = await client.sendDocument(
            conversationId,
            buffer,
            filename,
            att.contentType,
            caption,
            ...replyArg,
          );
          break;
      }
      sentIds.push(telegramItemId(conversationId, sent.message_id));
      lastDate = sent.date;
      successCount++;
    }

    // Stored under the last message, as before; the earlier ones are aliases.
    const aliases = sentIds.slice(0, -1);
    return {
      conversationId,
      platformItemId: sentIds[sentIds.length - 1],
      text,
      platformCreatedAt: new Date(lastDate * 1000),
      ...(aliases.length > 0 ? { platformAliasIds: aliases } : {}),
    };
  }

  /**
   * Send a contact (its first phone as `phone_number`, the name split on the
   * first space, and the whole card as a vCard) or a location: a venue when
   * it has a name or an address (sendVenue requires both: a missing one is
   * filled from what there is, the address line by the coordinates), else a
   * plain pin.
   */
  async sendDmCard(
    channel: ResolvedChannel,
    conversationId: string,
    card: DmCard,
    opts?: DmSendOptions,
  ): Promise<CreatedDm> {
    const client = this.telegram.forToken(channel.accessToken);
    const reply = replyOptions(conversationId, opts);
    const replyArg: [] | [TgMediaSendOptions] = reply ? [reply] : [];
    let sent: TgMessage;
    if ('contact' in card) {
      const { first, last } = splitContactName(card.contact.name);
      const vcard = telegramContactVcard(card.contact);
      sent = await client.sendContact(
        conversationId,
        {
          phoneNumber: card.contact.phones[0],
          firstName: first,
          ...(last ? { lastName: last } : {}),
          ...(vcard ? { vcard } : {}),
        },
        ...replyArg,
      );
    } else {
      const { latitude, longitude, name, address } = card.location;
      const title = name || address;
      sent = title
        ? await client.sendVenue(
            conversationId,
            latitude,
            longitude,
            title,
            name && address ? address : coordinatesText(latitude, longitude),
            ...replyArg,
          )
        : await client.sendLocation(
            conversationId,
            latitude,
            longitude,
            ...replyArg,
          );
    }
    return {
      conversationId,
      platformItemId: telegramItemId(conversationId, sent.message_id),
      text: dmCardText(card),
      platformCreatedAt: new Date(sent.date * 1000),
    };
  }

  async getReplyWindowState(): Promise<{
    canReply: boolean;
    reason?: string;
    windowExpiresAt?: Date;
  }> {
    return { canReply: true };
  }

  /** Delete our own sent message from the Telegram chat. The inbox only allows
   *  deleting `fromMe` messages, which the bot can always remove (within
   *  Telegram's ~48h window). Throws if Telegram refuses (too old / lacking
   *  group admin rights) — InboxService surfaces that as an error toast. */
  async deleteDm(
    channel: ResolvedChannel,
    conversationId: string,
    platformItemId: string,
  ): Promise<boolean> {
    const client = this.telegram.forToken(channel.accessToken);
    await client.deleteMessage(
      conversationId,
      telegramMessageId(platformItemId, conversationId),
    );
    return true;
  }

  /**
   * Set or remove (`emoji: null`) the bot's reaction on a message in this
   * chat. https://core.telegram.org/bots/api#setmessagereaction
   */
  async reactToDm(
    channel: ResolvedChannel,
    conversationId: string,
    platformItemId: string,
    emoji: string | null,
  ): Promise<void> {
    const client = this.telegram.forToken(channel.accessToken);
    await client.setMessageReaction(
      conversationId,
      telegramMessageId(platformItemId, conversationId),
      emoji,
    );
  }

  /**
   * Replace the text of a text message the bot sent.
   * https://core.telegram.org/bots/api#editmessagetext
   */
  async editDm(
    channel: ResolvedChannel,
    conversationId: string,
    platformItemId: string,
    text: string,
  ): Promise<void> {
    const client = this.telegram.forToken(channel.accessToken);
    await client.editMessageText(
      conversationId,
      telegramMessageId(platformItemId, conversationId),
      text,
    );
  }

  /**
   * Attachment `i`'s bytes. The URL comes from the request body
   * (DmAttachmentDto): SSRF guard. A refused URL is a 400 with plain copy
   * (and the count when some already went out); other errors pass through.
   */
  private async download(
    attachments: DmAttachmentInput[],
    i: number,
    uploaded: number,
  ): Promise<Buffer> {
    try {
      const res = await fetchPublicMedia(attachments[i].url);
      if (!res.ok) {
        throw new BadRequestException(
          `Failed to fetch attachment ${i + 1}/${attachments.length} from R2 after ${uploaded} uploaded: ${res.status} ${res.statusText}`,
        );
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      throw partialSendRefusal(err, i, attachments.length, uploaded) ?? err;
    }
  }
}
