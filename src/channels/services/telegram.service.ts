import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

interface TgResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

export interface TgUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface TgMessage {
  message_id: number;
  date: number;
  chat: {
    id: number;
    type: 'private' | 'group' | 'supergroup' | 'channel';
    title?: string;
    username?: string;
    first_name?: string;
    last_name?: string;
  };
  from?: TgUser;
  text?: string;
  caption?: string;
  entities?: TgEntity[];
  caption_entities?: TgEntity[];
  photo?: Array<{
    file_id: string;
    file_unique_id: string;
    width: number;
    height: number;
    file_size?: number;
  }>;
  voice?: {
    file_id: string;
    file_unique_id: string;
    duration: number;
    mime_type?: string;
    file_size?: number;
  };
  audio?: {
    file_id: string;
    file_unique_id: string;
    duration: number;
    mime_type?: string;
    file_size?: number;
    title?: string;
    performer?: string;
    file_name?: string;
  };
  video?: {
    file_id: string;
    file_unique_id: string;
    width: number;
    height: number;
    duration: number;
    mime_type?: string;
    file_size?: number;
    file_name?: string;
  };
  video_note?: {
    file_id: string;
    file_unique_id: string;
    length: number;
    duration: number;
    file_size?: number;
  };
  document?: {
    file_id: string;
    file_unique_id: string;
    file_name?: string;
    mime_type?: string;
    file_size?: number;
  };
  sticker?: {
    file_id: string;
    file_unique_id: string;
    file_size?: number;
    mime_type?: string;
  };
  reply_to_message?: TgMessage;
}

export interface TgEntity {
  type: string;
  offset: number;
  length: number;
  url?: string;
  user?: TgUser;
}

export interface TgInlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
}

/** Options of an upload send. `replyToMessageId` makes it a reply to that message. */
export interface TgMediaSendOptions {
  replyToMessageId?: number;
}

/**
 * The Bot API's `reply_parameters` for answering `messageId`. A message
 * deleted on Telegram is one we may never have heard about, and the reply
 * would be refused (and every retry with it): `allow_sending_without_reply`
 * sends it as a plain message instead. Bot API 7.0 replaced the top-level
 * `reply_to_message_id` / `allow_sending_without_reply` with this object
 * (https://core.telegram.org/bots/api#replyparameters).
 */
function replyParameters(messageId: number): {
  message_id: number;
  allow_sending_without_reply: true;
} {
  return { message_id: messageId, allow_sending_without_reply: true };
}

export class TelegramClient {
  private readonly baseUrl: string;
  private readonly fileBaseUrl: string;

  constructor(
    private readonly token: string,
    private readonly logger: Logger,
  ) {
    this.baseUrl = `https://api.telegram.org/bot${token}`;
    this.fileBaseUrl = `https://api.telegram.org/file/bot${token}`;
  }

  private async callJson<T>(
    method: string,
    body: Record<string, unknown>,
  ): Promise<T> {
    const res = await fetch(`${this.baseUrl}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as TgResponse<T>;
    if (!json.ok || json.result === undefined) {
      throw new BadRequestException(
        `tg.${method} failed: ${json.description ?? `HTTP ${res.status}`}`,
      );
    }
    return json.result;
  }

  private async callMultipart<T>(method: string, form: FormData): Promise<T> {
    const res = await fetch(`${this.baseUrl}/${method}`, {
      method: 'POST',
      body: form,
    });
    const json = (await res.json()) as TgResponse<T>;
    if (!json.ok || json.result === undefined) {
      throw new BadRequestException(
        `tg.${method} failed: ${json.description ?? `HTTP ${res.status}`}`,
      );
    }
    return json.result;
  }

  async getMe(): Promise<TgUser> {
    return this.callJson<TgUser>('getMe', {});
  }

  async setWebhook(url: string, secretToken: string): Promise<true> {
    return this.callJson<true>('setWebhook', {
      url,
      secret_token: secretToken,
      // `message_reaction` must be named explicitly: an empty list (and the
      // default) leaves it out. Kept by Telegram until the next setWebhook,
      // so only bots connected after it was added receive reactions.
      // https://core.telegram.org/bots/api#setwebhook
      allowed_updates: [
        'message',
        'edited_message',
        'callback_query',
        'my_chat_member',
        'message_reaction',
      ],
    });
  }

  async sendMessage(
    chatId: string | number,
    text: string,
    options: {
      replyToMessageId?: number;
      replyMarkup?: { inline_keyboard: TgInlineKeyboardButton[][] };
      parseMode?: 'MarkdownV2' | 'HTML';
    } = {},
  ): Promise<TgMessage> {
    return this.callJson<TgMessage>('sendMessage', {
      chat_id: chatId,
      text,
      ...(options.replyToMessageId && {
        reply_parameters: replyParameters(options.replyToMessageId),
      }),
      ...(options.replyMarkup && { reply_markup: options.replyMarkup }),
      ...(options.parseMode && { parse_mode: options.parseMode }),
    });
  }

  /**
   * Send a phone contact. `reply` makes it a reply to that message.
   * https://core.telegram.org/bots/api#sendcontact
   */
  async sendContact(
    chatId: string | number,
    contact: {
      phoneNumber: string;
      firstName: string;
      lastName?: string;
      /** "Additional data about the contact in the form of a vCard, 0-2048 bytes". */
      vcard?: string;
    },
    reply: TgMediaSendOptions = {},
  ): Promise<TgMessage> {
    return this.callJson<TgMessage>('sendContact', {
      chat_id: chatId,
      phone_number: contact.phoneNumber,
      first_name: contact.firstName,
      ...(contact.lastName && { last_name: contact.lastName }),
      ...(contact.vcard && { vcard: contact.vcard }),
      ...(reply.replyToMessageId && {
        reply_parameters: replyParameters(reply.replyToMessageId),
      }),
    });
  }

  /** A point on the map. https://core.telegram.org/bots/api#sendlocation */
  async sendLocation(
    chatId: string | number,
    latitude: number,
    longitude: number,
    reply: TgMediaSendOptions = {},
  ): Promise<TgMessage> {
    return this.callJson<TgMessage>('sendLocation', {
      chat_id: chatId,
      latitude,
      longitude,
      ...(reply.replyToMessageId && {
        reply_parameters: replyParameters(reply.replyToMessageId),
      }),
    });
  }

  /**
   * A named place: title and address are both required.
   * https://core.telegram.org/bots/api#sendvenue
   */
  async sendVenue(
    chatId: string | number,
    latitude: number,
    longitude: number,
    title: string,
    address: string,
    reply: TgMediaSendOptions = {},
  ): Promise<TgMessage> {
    return this.callJson<TgMessage>('sendVenue', {
      chat_id: chatId,
      latitude,
      longitude,
      title,
      address,
      ...(reply.replyToMessageId && {
        reply_parameters: replyParameters(reply.replyToMessageId),
      }),
    });
  }

  /**
   * Set the bot's reaction on a message, replacing the one it had; `null`
   * removes it (an empty list). A bot sets at most one reaction, and only
   * from the emoji Telegram allows (anything else is REACTION_INVALID).
   * https://core.telegram.org/bots/api#setmessagereaction
   */
  async setMessageReaction(
    chatId: string | number,
    messageId: number,
    emoji: string | null,
  ): Promise<true> {
    return this.callJson<true>('setMessageReaction', {
      chat_id: chatId,
      message_id: messageId,
      reaction: emoji ? [{ type: 'emoji', emoji }] : [],
    });
  }

  /** Replace a text message's text. https://core.telegram.org/bots/api#editmessagetext */
  async editMessageText(
    chatId: string | number,
    messageId: number,
    text: string,
  ): Promise<true | TgMessage> {
    return this.callJson<true | TgMessage>('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
    });
  }

  /** Delete a message. Telegram lets a bot delete its own outgoing messages,
   *  and incoming messages in private chats; in groups/supergroups the bot
   *  needs the `can_delete_messages` admin right. Messages older than 48h
   *  generally can't be deleted — Telegram returns an error, which propagates
   *  as a thrown BadRequestException for the caller to surface. */
  async deleteMessage(
    chatId: string | number,
    messageId: number,
  ): Promise<true> {
    return this.callJson<true>('deleteMessage', {
      chat_id: chatId,
      message_id: messageId,
    });
  }

  async answerCallbackQuery(
    callbackQueryId: string,
    text?: string,
    showAlert = false,
  ): Promise<true> {
    return this.callJson<true>('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      ...(text && { text }),
      show_alert: showAlert,
    });
  }

  async getChatAdministrators(
    chatId: string | number,
  ): Promise<Array<{ user: TgUser; status: string }>> {
    return this.callJson('getChatAdministrators', { chat_id: chatId });
  }

  async getFile(
    fileId: string,
  ): Promise<{ file_path: string; file_size?: number }> {
    return this.callJson('getFile', { file_id: fileId });
  }

  /** Returns the `file_id` of the largest resolution of a user's current
   *  profile photo, or null when the user has no photo / hides it via privacy
   *  settings. Never throws — avatar resolution is best-effort and must not
   *  block message ingest. */
  async getUserProfilePhotoFileId(
    userId: number | string,
  ): Promise<string | null> {
    try {
      const res = await this.callJson<{
        total_count: number;
        photos: Array<Array<{ file_id: string; file_size?: number }>>;
      }>('getUserProfilePhotos', { user_id: userId, limit: 1 });
      const firstPhoto = res.photos?.[0];
      if (!firstPhoto || firstPhoto.length === 0) return null;
      // Telegram orders sizes ascending — last entry is the largest.
      return firstPhoto[firstPhoto.length - 1].file_id;
    } catch (err) {
      this.logger.warn(
        `getUserProfilePhotos failed for user ${userId}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /** No auth header needed — the bot token is embedded in `fileBaseUrl` per
   *  Telegram's file API spec. */
  async downloadFile(
    filePath: string,
  ): Promise<{ buffer: Buffer; contentType: string; sizeBytes: number }> {
    const res = await fetch(`${this.fileBaseUrl}/${filePath}`);
    if (!res.ok) {
      throw new BadRequestException(
        `tg file download failed: ${res.status} ${res.statusText}`,
      );
    }
    const ab = await res.arrayBuffer();
    const buffer = Buffer.from(ab);
    const contentType =
      res.headers.get('content-type')?.split(';')[0]?.trim() ||
      'application/octet-stream';
    return { buffer, contentType, sizeBytes: buffer.length };
  }

  private buildMediaForm(
    chatId: string | number,
    fieldName:
      | 'photo'
      | 'voice'
      | 'audio'
      | 'video'
      | 'video_note'
      | 'document',
    buffer: Buffer,
    filename: string,
    contentType: string,
    caption?: string,
    options: TgMediaSendOptions = {},
  ): FormData {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (caption) form.append('caption', caption);
    if (options.replyToMessageId) {
      // An object field of a multipart body goes as its JSON.
      form.append(
        'reply_parameters',
        JSON.stringify(replyParameters(options.replyToMessageId)),
      );
    }
    const blob = new Blob([new Uint8Array(buffer)], { type: contentType });
    form.append(fieldName, blob, filename);
    return form;
  }

  async sendPhoto(
    chatId: string | number,
    buffer: Buffer,
    filename: string,
    contentType: string,
    caption?: string,
    options: TgMediaSendOptions = {},
  ): Promise<TgMessage> {
    return this.callMultipart<TgMessage>(
      'sendPhoto',
      this.buildMediaForm(
        chatId,
        'photo',
        buffer,
        filename,
        contentType,
        caption,
        options,
      ),
    );
  }

  async sendVoice(
    chatId: string | number,
    buffer: Buffer,
    filename: string,
    contentType: string,
    caption?: string,
    options: TgMediaSendOptions = {},
  ): Promise<TgMessage> {
    return this.callMultipart<TgMessage>(
      'sendVoice',
      this.buildMediaForm(
        chatId,
        'voice',
        buffer,
        filename,
        contentType,
        caption,
        options,
      ),
    );
  }

  async sendAudio(
    chatId: string | number,
    buffer: Buffer,
    filename: string,
    contentType: string,
    caption?: string,
    options: TgMediaSendOptions = {},
  ): Promise<TgMessage> {
    return this.callMultipart<TgMessage>(
      'sendAudio',
      this.buildMediaForm(
        chatId,
        'audio',
        buffer,
        filename,
        contentType,
        caption,
        options,
      ),
    );
  }

  async sendVideo(
    chatId: string | number,
    buffer: Buffer,
    filename: string,
    contentType: string,
    caption?: string,
    options: TgMediaSendOptions = {},
  ): Promise<TgMessage> {
    return this.callMultipart<TgMessage>(
      'sendVideo',
      this.buildMediaForm(
        chatId,
        'video',
        buffer,
        filename,
        contentType,
        caption,
        options,
      ),
    );
  }

  async sendDocument(
    chatId: string | number,
    buffer: Buffer,
    filename: string,
    contentType: string,
    caption?: string,
    options: TgMediaSendOptions = {},
  ): Promise<TgMessage> {
    return this.callMultipart<TgMessage>(
      'sendDocument',
      this.buildMediaForm(
        chatId,
        'document',
        buffer,
        filename,
        contentType,
        caption,
        options,
      ),
    );
  }

  /** Replace `text_mention` entity ranges with `@<first_name>` so the inbox
   *  shows a human-readable mention instead of opaque user_id markup. Other
   *  entity types (plain `@username`, URLs, hashtags) pass through untouched. */
  resolveEntities(text: string, entities: TgEntity[] | undefined): string {
    if (!text || !entities || entities.length === 0) return text;
    const sorted = [...entities].sort((a, b) => a.offset - b.offset);
    let out = '';
    let cursor = 0;
    for (const e of sorted) {
      out += text.slice(cursor, e.offset);
      if (e.type === 'text_mention' && e.user) {
        const name = e.user.username
          ? `@${e.user.username}`
          : `@${e.user.first_name}`;
        out += name;
      } else {
        out += text.slice(e.offset, e.offset + e.length);
      }
      cursor = e.offset + e.length;
    }
    out += text.slice(cursor);
    return out;
  }

  async deleteWebhook(): Promise<true> {
    return this.callJson<true>('deleteWebhook', {
      drop_pending_updates: false,
    });
  }

  async getWebhookInfo(): Promise<{
    url: string;
    last_error_message?: string;
  }> {
    return this.callJson('getWebhookInfo', {});
  }
}

@Injectable()
export class TelegramService {
  private readonly logger = new Logger(TelegramService.name);
  private readonly envToken: string;

  constructor(private readonly config: ConfigService) {
    this.envToken = this.config.get<string>('TELEGRAM_BOT_TOKEN', '');
  }

  /** Build a client bound to a specific bot token. Falls back to the env
   *  token only when no token is passed (dev/local). */
  forToken(token?: string): TelegramClient {
    const effective = token ?? this.envToken;
    if (!effective) {
      throw new BadRequestException('No Telegram bot token available.');
    }
    return new TelegramClient(effective, this.logger);
  }
}
