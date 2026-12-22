import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import { isDisconnected } from '../../channels/lib/live-channel';
import { db } from '../../drizzle/db';
import { socialMediaChannels } from '../../drizzle/schema/channels.schema';
import { inboxItems } from '../../drizzle/schema/inbox.schema';
import { QUEUES } from '../../queue/queue.module';
import { InboxService } from '../inbox.service';
import { InboxReactionsService } from '../services/inbox-reactions.service';
import {
  TelegramService,
  TelegramClient,
  type TgMessage,
} from '../../channels/services/telegram.service';
import { CloudflareR2Service } from '../../media/cloudflare-r2.service';
import type { R2MediaKind } from '../../media/cloudflare-r2.service';
import { ChannelService } from '../../channels/services/channel.service';
import type {
  ContactCard,
  SharedLocation,
} from '../conversations/dto/contract';
import {
  contactCardOf,
  contactTextOf,
  locationTextOf,
  sharedLocationOf,
} from '../lib/dm-cards';
import { telegramItemId } from '../lib/telegram-item-id';

/**
 * The Bot API fields of a shared location, venue or contact
 * (core.telegram.org/bots/api#message). Read as unknown: `TgMessage` does not
 * declare them, and a malformed one must cost the card, not the message.
 */
interface TgCardFields {
  /** Location: `{ latitude, longitude, ... }`. Also set on a venue. */
  location?: unknown;
  /** Venue: `{ location, title, address, ... }`. */
  venue?: unknown;
  /** Contact: `{ phone_number, first_name, last_name?, user_id?, vcard? }`. */
  contact?: unknown;
}

/**
 * A `message_reaction` update (core.telegram.org/bots/api#messagereactionupdated).
 * Local and narrow: `TgMessage` lives with the Telegram client, and every
 * field is read defensively.
 */
interface TgReactionUpdate {
  chat?: { id?: number | string };
  message_id?: number | string;
  /** Absent when the reaction is anonymous (`actor_chat` then). */
  user?: { id?: number | string; is_bot?: boolean };
  actor_chat?: { id?: number | string };
  new_reaction?: unknown;
}

/** An `edited_message`: a Message, plus the time of the edit. */
type TgEditedMessage = TgMessage & { edit_date?: number };

/**
 * The reaction a Telegram user now shows on a message: the first emoji of
 * `new_reaction`. An empty list, or only custom / paid reactions, is null:
 * the user no longer shows an emoji we can display, so theirs is removed.
 */
export function telegramReactionEmojiOf(newReaction: unknown): string | null {
  if (!Array.isArray(newReaction)) return null;
  for (const r of newReaction) {
    if (
      isRecord(r) &&
      r.type === 'emoji' &&
      typeof r.emoji === 'string' &&
      r.emoji !== ''
    ) {
      return r.emoji;
    }
  }
  return null;
}

interface TgCard {
  text: string;
  location?: SharedLocation;
  contact?: ContactCard;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The card of a location / venue / contact message, or null for any other.
 * A venue wins over its `location` (it names the place). Unreadable data
 * keeps the message as 'Location' / 'Contact' without a card.
 */
export function telegramCardOf(message: TgCardFields): TgCard | null {
  if (message.venue !== undefined || message.location !== undefined) {
    const venue = isRecord(message.venue) ? message.venue : null;
    const at = venue && isRecord(venue.location) ? venue.location : null;
    const location = venue
      ? sharedLocationOf({
          latitude: at?.latitude,
          longitude: at?.longitude,
          name: venue.title,
          address: venue.address,
        })
      : null;
    const plain =
      location ??
      (isRecord(message.location)
        ? sharedLocationOf({
            latitude: message.location.latitude,
            longitude: message.location.longitude,
          })
        : null);
    return plain
      ? { text: locationTextOf(plain), location: plain }
      : { text: locationTextOf(null) };
  }
  if (message.contact !== undefined) {
    const c = isRecord(message.contact) ? message.contact : {};
    const name = [c.first_name, c.last_name]
      .filter((p): p is string => typeof p === 'string' && p.trim() !== '')
      .map((p) => p.trim())
      .join(' ');
    const contact = contactCardOf({
      name,
      phones: [c.phone_number],
      emails: [],
    });
    return contact
      ? { text: contactTextOf(contact), contact }
      : { text: contactTextOf(null) };
  }
  return null;
}

/** How long a missing avatar is remembered before Telegram is asked again. */
const AVATAR_MISS_TTL_MS = 60 * 60 * 1000;

@Processor(QUEUES.TELEGRAM_INGEST)
export class TelegramIngestProcessor extends WorkerHost {
  private readonly logger = new Logger(TelegramIngestProcessor.name);
  /** Per-author avatar cache (telegram user id → R2 url | null). Avoids
   *  re-fetching + re-uploading a profile photo for every message. A url is
   *  kept for the process lifetime (survives restarts via the DB-reuse path);
   *  null (no photo, privacy-restricted, or a failed fetch) only for
   *  AVATAR_MISS_TTL_MS, so one failure does not cost the avatar until a
   *  restart. */
  private readonly avatarCache = new Map<
    string,
    { url: string | null; at: number }
  >();

  constructor(
    private readonly inbox: InboxService,
    private readonly telegram: TelegramService,
    private readonly r2: CloudflareR2Service,
    private readonly channelService: ChannelService,
    private readonly reactions: InboxReactionsService,
  ) {
    super();
  }

  async process(job: Job<Record<string, unknown>>): Promise<void> {
    const channelId = job.data.channelId as number;
    const workspaceId = job.data.workspaceId as string;
    const update = job.data.update as Record<string, unknown>;
    if (!channelId || !workspaceId || !update) {
      this.logger.warn(`Telegram ingest: malformed job ${job.id} — skipping`);
      return;
    }

    const [channel] = await db
      .select()
      .from(socialMediaChannels)
      .where(eq(socialMediaChannels.id, channelId))
      .limit(1);
    if (!channel) {
      this.logger.warn(`Telegram ingest: channel ${channelId} not found`);
      return;
    }
    // Queued before the disconnect: dropped, the bot is history now.
    if (isDisconnected(channel)) {
      this.logger.log(`Telegram ingest: channel ${channelId} is disconnected`);
      return;
    }
    const botId = Number(channel.platformAccountId);

    // A reaction needs no token: it only changes a row we already hold.
    if (isRecord(update.message_reaction)) {
      await this.applyReaction(
        channel.id,
        botId,
        update.message_reaction as unknown as TgReactionUpdate,
      );
      return;
    }

    const token = await this.channelService.getAccessToken(
      channelId,
      workspaceId,
    );
    const tg = this.telegram.forToken(token);

    if (isRecord(update.edited_message)) {
      await this.applyEdit(
        tg,
        channel.id,
        workspaceId,
        update.edited_message as unknown as TgEditedMessage,
      );
      return;
    }

    const message = update.message as TgMessage | undefined;
    if (!message) return; // callback_query / my_chat_member: ignored
    if (message.from?.is_bot && message.from.id === botId) return;

    await this.ingestPlainMessage(tg, channel, workspaceId, message);
  }

  /**
   * A user's reaction changed. Telegram sends the whole new list; we keep one
   * emoji per user, so the first emoji of it, or a removal when none is left.
   * Message ids repeat across chats: the stored id is chat-qualified, and
   * the chat scopes the lookup too.
   */
  private async applyReaction(
    channelId: number,
    botId: number,
    r: TgReactionUpdate,
  ): Promise<void> {
    const chatId = r.chat?.id;
    const messageId = r.message_id;
    const actor = r.user?.id ?? r.actor_chat?.id;
    if (chatId == null || messageId == null || actor == null) return;
    await this.reactions.applyReaction({
      channelId,
      targetPlatformItemId: telegramItemId(chatId, messageId),
      // Telegram sends no update for a bot's own reactions; just in case.
      actorKey: Number(actor) === botId ? 'me' : String(actor),
      emoji: telegramReactionEmojiOf(r.new_reaction),
      conversationId: String(chatId),
    });
  }

  /**
   * A message the user edited: the stored text is replaced (and `editedAt`
   * stamped) and an open chat refetches. Only a message we hold in THIS chat
   * (ids repeat across chats, so the stored id is chat-qualified), and only
   * a text or caption edit: a live
   * location sends an `edited_message` on every move and has no text.
   */
  private async applyEdit(
    tg: TelegramClient,
    channelId: number,
    workspaceId: string,
    message: TgEditedMessage,
  ): Promise<void> {
    const raw = message.text ?? message.caption;
    if (typeof raw !== 'string') return;
    const platformItemId = telegramItemId(message.chat.id, message.message_id);
    const [held] = await db
      .select({ id: inboxItems.id })
      .from(inboxItems)
      .where(
        and(
          eq(inboxItems.channelId, channelId),
          eq(inboxItems.platformItemId, platformItemId),
          eq(inboxItems.conversationId, String(message.chat.id)),
        ),
      )
      .limit(1);
    if (!held) return;

    const text = tg.resolveEntities(
      raw,
      message.entities ?? message.caption_entities,
    );
    const seconds = message.edit_date ?? message.date;
    const edited = await this.inbox.editDmByPlatformItemId({
      workspaceId,
      channelId,
      platformItemId,
      text,
      editedAt: seconds ? new Date(seconds * 1000) : new Date(),
    });
    if (edited) await this.reactions.notifyChanged(channelId, platformItemId);
  }

  private async ingestPlainMessage(
    tg: TelegramClient,
    channel: typeof socialMediaChannels.$inferSelect,
    workspaceId: string,
    message: TgMessage,
  ): Promise<void> {
    const chatIdStr = String(message.chat.id);

    const from = message.from;
    const displayName = from
      ? [from.first_name, from.last_name].filter(Boolean).join(' ').trim() ||
        from.username ||
        'Telegram user'
      : 'Telegram user';

    const resolvedText = tg.resolveEntities(
      message.text ?? message.caption ?? '',
      message.entities ?? message.caption_entities,
    );

    const authorAvatarUrl = from
      ? await this.resolveAuthorAvatar(
          tg,
          String(from.id),
          workspaceId,
          channel.id,
        )
      : null;

    // Phase 1.B media rehost — Slack-parity pattern: download from Telegram
    // CDN with bot token, upload to R2, store the durable public URL.
    type RehostedAttachment = {
      kind: 'image' | 'video' | 'audio' | 'voice' | 'file';
      url: string;
      contentType?: string;
      name: string | null;
      size: number;
    };
    const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
    const rehosted: RehostedAttachment[] = [];

    type MediaRef = {
      field:
        | 'photo'
        | 'voice'
        | 'audio'
        | 'video'
        | 'video_note'
        | 'document'
        | 'sticker';
      fileId: string;
      size?: number;
      mime?: string;
      filename?: string;
    };
    const mediaRefs: MediaRef[] = [];
    if (Array.isArray(message.photo) && message.photo.length > 0) {
      const largest = message.photo[message.photo.length - 1];
      mediaRefs.push({
        field: 'photo',
        fileId: largest.file_id,
        size: largest.file_size,
      });
    }
    if (message.voice)
      mediaRefs.push({
        field: 'voice',
        fileId: message.voice.file_id,
        size: message.voice.file_size,
        mime: message.voice.mime_type,
      });
    if (message.audio)
      mediaRefs.push({
        field: 'audio',
        fileId: message.audio.file_id,
        size: message.audio.file_size,
        mime: message.audio.mime_type,
        filename: message.audio.file_name,
      });
    if (message.video)
      mediaRefs.push({
        field: 'video',
        fileId: message.video.file_id,
        size: message.video.file_size,
        mime: message.video.mime_type,
        filename: message.video.file_name,
      });
    if (message.video_note)
      mediaRefs.push({
        field: 'video_note',
        fileId: message.video_note.file_id,
        size: message.video_note.file_size,
      });
    if (message.document)
      mediaRefs.push({
        field: 'document',
        fileId: message.document.file_id,
        size: message.document.file_size,
        mime: message.document.mime_type,
        filename: message.document.file_name,
      });
    if (message.sticker)
      mediaRefs.push({
        field: 'sticker',
        fileId: message.sticker.file_id,
        size: message.sticker.file_size,
        mime: message.sticker.mime_type,
      });

    for (const ref of mediaRefs) {
      if (ref.size && ref.size > MAX_DOWNLOAD_BYTES) {
        this.logger.warn(
          `Skipping Telegram ${ref.field} ${ref.fileId} — ${ref.size} bytes exceeds 20 MB Bot API download limit`,
        );
        continue;
      }
      try {
        const file = await tg.getFile(ref.fileId);
        if (!file.file_path) continue;
        const downloaded = await tg.downloadFile(file.file_path);
        const { r2Kind, dmKind } = this.classifyTelegramMedia(
          ref.field,
          ref.mime ?? downloaded.contentType,
        );
        const filename =
          ref.filename ??
          file.file_path.split('/').pop() ??
          `telegram-${ref.fileId}`;
        const finalContentType = ref.mime ?? downloaded.contentType;
        const { publicUrl } = await this.r2.uploadBuffer({
          kind: r2Kind,
          workspaceId,
          buffer: downloaded.buffer,
          contentType: finalContentType,
          filename,
        });
        rehosted.push({
          kind: dmKind,
          url: publicUrl,
          contentType: finalContentType,
          // Only the sender's own file name is shown; the file-path tail
          // used for the R2 key above is Telegram's, so a photo has none.
          name: ref.filename ?? null,
          // The bytes we stored, not Telegram's file_size claim.
          size: downloaded.buffer.length,
        });
      } catch (err) {
        this.logger.error(
          `Failed to rehost Telegram ${ref.field} ${ref.fileId} for chat ${message.chat.id}: ${(err as Error).message}`,
        );
      }
    }

    // A location / venue / contact has no text of its own: it reads as the
    // place or contact name, and its data rides on metadata.
    const card = telegramCardOf(message as TgMessage & TgCardFields);

    await this.inbox.upsertDm({
      workspaceId,
      channelId: channel.id,
      platform: 'telegram',
      conversationId: chatIdStr,
      // Chat-qualified: Telegram numbers messages per chat. A reply_to_message
      // is always in the same chat (another chat's is an external_reply).
      platformItemId: telegramItemId(chatIdStr, message.message_id),
      platformParentId: message.reply_to_message
        ? telegramItemId(chatIdStr, message.reply_to_message.message_id)
        : null,
      authorPlatformId: from ? String(from.id) : null,
      authorHandle: from?.username ?? null,
      authorDisplayName: displayName,
      authorAvatarUrl,
      text: card && resolvedText === '' ? card.text : resolvedText,
      fromMe: false,
      platformCreatedAt: new Date(message.date * 1000),
      metadata: {
        chatType: message.chat.type,
        ...(card?.location ? { location: card.location } : {}),
        ...(card?.contact ? { contact: card.contact } : {}),
      },
      attachments: rehosted.length > 0 ? rehosted : undefined,
    });
  }

  /** Resolve an author's avatar to a durable R2 URL, cheaply.
   *
   *  Resolution order (each step avoids the next, more expensive one):
   *    1. in-memory cache (this process)
   *    2. reuse the avatar URL from a prior ingested message by the same
   *       author on this channel (survives restarts, no Telegram API hit)
   *    3. fetch the profile photo from Telegram → rehost to R2
   *
   *  Best-effort: any failure resolves to null and the UI falls back to an
   *  initials avatar. Never throws — must not block message ingest. */
  private async resolveAuthorAvatar(
    tg: TelegramClient,
    authorId: string,
    workspaceId: string,
    channelId: number,
  ): Promise<string | null> {
    const cached = this.avatarCache.get(authorId);
    if (
      cached &&
      (cached.url !== null || Date.now() - cached.at < AVATAR_MISS_TTL_MS)
    ) {
      return cached.url;
    }

    // Step 2 — reuse a previously rehosted avatar for this author.
    try {
      const [prior] = await db
        .select({ url: inboxItems.authorAvatarUrl })
        .from(inboxItems)
        .where(
          and(
            eq(inboxItems.channelId, channelId),
            eq(inboxItems.authorPlatformId, authorId),
            isNotNull(inboxItems.authorAvatarUrl),
          ),
        )
        .orderBy(desc(inboxItems.createdAt))
        .limit(1);
      if (prior?.url) {
        this.cacheAvatar(authorId, prior.url);
        return prior.url;
      }
    } catch (err) {
      this.logger.warn(
        `Avatar DB-reuse lookup failed for author ${authorId}: ${(err as Error).message}`,
      );
    }

    // Step 3 — fetch from Telegram and rehost to R2.
    try {
      const fileId = await tg.getUserProfilePhotoFileId(authorId);
      if (!fileId) {
        this.cacheAvatar(authorId, null);
        return null;
      }
      const file = await tg.getFile(fileId);
      if (!file.file_path) {
        this.cacheAvatar(authorId, null);
        return null;
      }
      const downloaded = await tg.downloadFile(file.file_path);
      const { publicUrl } = await this.r2.uploadBuffer({
        kind: 'image',
        workspaceId,
        buffer: downloaded.buffer,
        contentType: downloaded.contentType,
        filename: `tg-avatar-${authorId}.jpg`,
      });
      this.cacheAvatar(authorId, publicUrl);
      return publicUrl;
    } catch (err) {
      this.logger.warn(
        `Avatar fetch/rehost failed for author ${authorId}: ${(err as Error).message}`,
      );
      this.cacheAvatar(authorId, null);
      return null;
    }
  }

  private cacheAvatar(authorId: string, url: string | null): void {
    this.avatarCache.set(authorId, { url, at: Date.now() });
  }

  /** Map a Telegram message media field to our R2 storage kind + the DM
   *  attachment kind the frontend renders. */
  private classifyTelegramMedia(
    field:
      | 'photo'
      | 'voice'
      | 'audio'
      | 'video'
      | 'video_note'
      | 'document'
      | 'sticker',
    mimeType?: string,
  ): {
    r2Kind: R2MediaKind;
    dmKind: 'image' | 'video' | 'audio' | 'voice' | 'file';
  } {
    switch (field) {
      case 'photo':
        return { r2Kind: 'image', dmKind: 'image' };
      case 'voice':
        return { r2Kind: 'voice', dmKind: 'voice' };
      case 'audio':
        return { r2Kind: 'voice', dmKind: 'audio' };
      case 'video':
      case 'video_note':
        return { r2Kind: 'video', dmKind: 'video' };
      case 'document': {
        const mime = (mimeType ?? '').toLowerCase();
        if (mime.startsWith('image/'))
          return { r2Kind: 'image', dmKind: 'image' };
        if (mime.startsWith('video/'))
          return { r2Kind: 'video', dmKind: 'video' };
        if (mime.startsWith('audio/'))
          return { r2Kind: 'voice', dmKind: 'audio' };
        return { r2Kind: 'file', dmKind: 'file' };
      }
      case 'sticker':
        return { r2Kind: 'file', dmKind: 'file' };
    }
  }
}
