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
import type { DmAttachmentInput } from './inbox-adapter.interface';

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
  ): Promise<CreatedDm> {
    const client = this.telegram.forToken(channel.accessToken);
    const res = await client.sendMessage(conversationId, text);
    return {
      conversationId,
      platformItemId: String(res.message_id),
      text,
      platformCreatedAt: new Date(res.date * 1000),
    };
  }

  async sendDmWithAttachments(
    channel: ResolvedChannel,
    conversationId: string,
    text: string,
    attachments: DmAttachmentInput[],
  ): Promise<CreatedDm> {
    if (attachments.length === 0) {
      return this.sendDm(channel, conversationId, text);
    }

    const client = this.telegram.forToken(channel.accessToken);
    let lastMessageId = 0;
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

      let sent;
      switch (att.kind) {
        case 'image':
          sent = await client.sendPhoto(
            conversationId,
            buffer,
            filename,
            att.contentType,
            caption,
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
          );
          break;
        case 'audio':
          sent = await client.sendAudio(
            conversationId,
            buffer,
            filename,
            att.contentType,
            caption,
          );
          break;
        case 'video':
          sent = await client.sendVideo(
            conversationId,
            buffer,
            filename,
            att.contentType,
            caption,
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
          );
          break;
      }
      lastMessageId = sent.message_id;
      lastDate = sent.date;
      successCount++;
    }

    return {
      conversationId,
      platformItemId: String(lastMessageId),
      text,
      platformCreatedAt: new Date(lastDate * 1000),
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
    await client.deleteMessage(conversationId, Number(platformItemId));
    return true;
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
