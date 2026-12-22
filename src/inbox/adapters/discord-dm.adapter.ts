import { Injectable } from '@nestjs/common';
import { DiscordService } from '../../channels/services/discord.service';
import type {
  PlatformDmAdapter,
  ResolvedChannel,
  FetchedDm,
  CreatedDm,
  DmConversationSummary,
  DmAttachmentInput,
  DmSendOptions,
} from './inbox-adapter.interface';

/**
 * Discord DM adapter. Discord is ingest-driven (the gateway pushes messages into
 * inbox_items), so list/fetch are no-ops here — the inbox list is served from
 * stored rows, not a REST list (Discord exposes no "list all conversations"
 * endpoint). This adapter implements the OUTBOUND surface (send / reply / delete)
 * plus the always-open window state.
 *
 * conversationId == Discord channel id (DM channel or guild channel).
 * platformItemId == Discord message id.
 */
@Injectable()
export class DiscordDmAdapter implements PlatformDmAdapter {
  readonly platform = 'discord' as const;

  constructor(private readonly discord: DiscordService) {}

  async listConversations(): Promise<DmConversationSummary[]> {
    return [];
  }

  async fetchConversationMessages(): Promise<FetchedDm[]> {
    return [];
  }

  async sendDm(
    _channel: ResolvedChannel,
    conversationId: string,
    text: string,
    opts?: DmSendOptions,
  ): Promise<CreatedDm> {
    const res = await this.discord.createMessage(conversationId, {
      content: text,
      ...(opts?.replyToPlatformId
        ? { messageReferenceId: opts.replyToPlatformId }
        : {}),
    });
    return {
      conversationId,
      platformItemId: res.id,
      text,
      platformCreatedAt: new Date(),
    };
  }

  async sendDmWithAttachments(
    _channel: ResolvedChannel,
    conversationId: string,
    text: string,
    attachments: DmAttachmentInput[],
    opts?: DmSendOptions,
  ): Promise<CreatedDm> {
    const files: { name: string; data: Buffer; contentType?: string }[] = [];
    for (let i = 0; i < attachments.length; i++) {
      const att = attachments[i];
      const dl = await this.discord.downloadAttachment(att.url);
      const tail = att.url.split('/').pop() ?? `attachment-${i}`;
      files.push({
        name: decodeURIComponent(tail),
        data: dl.buffer,
        contentType: att.contentType,
      });
    }
    const res = await this.discord.createMessage(conversationId, {
      content: text || undefined,
      files,
      // Discord sends the text and every file as one message, so the reply
      // covers all of it.
      ...(opts?.replyToPlatformId
        ? { messageReferenceId: opts.replyToPlatformId }
        : {}),
    });
    return {
      conversationId,
      platformItemId: res.id,
      text,
      platformCreatedAt: new Date(),
    };
  }

  async getReplyWindowState(): Promise<{ canReply: boolean }> {
    return { canReply: true };
  }

  /**
   * Set our reaction to `emoji`, or remove ours (`null`). Discord keys a
   * removal by emoji and lets one account hold several reactions, so the
   * previous one is removed first when it differs: the inbox keeps one per
   * account, as the other platforms do.
   */
  async reactToDm(
    _channel: ResolvedChannel,
    conversationId: string,
    platformItemId: string,
    emoji: string | null,
    previousEmoji?: string,
  ): Promise<void> {
    if (previousEmoji && previousEmoji !== emoji) {
      await this.discord.setOwnReaction(
        conversationId,
        platformItemId,
        previousEmoji,
        false,
      );
    }
    if (emoji) {
      await this.discord.setOwnReaction(
        conversationId,
        platformItemId,
        emoji,
        true,
      );
    }
  }

  async editDm(
    _channel: ResolvedChannel,
    conversationId: string,
    platformItemId: string,
    text: string,
  ): Promise<void> {
    await this.discord.editMessage(conversationId, platformItemId, text);
  }

  async deleteDm(
    _channel: ResolvedChannel,
    conversationId: string,
    platformItemId: string,
  ): Promise<boolean> {
    return this.discord.deleteMessage(conversationId, platformItemId);
  }
}
