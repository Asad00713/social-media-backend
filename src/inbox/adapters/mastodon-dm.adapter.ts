import { Injectable, Logger } from '@nestjs/common';
import { MastodonService } from '../../channels/services/mastodon.service';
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
 * Mastodon Direct DM adapter.
 *
 * Mastodon DMs are statuses with `visibility: 'direct'`. The /api/v1/conversations
 * endpoint groups them. Conversation id = Mastodon's native `conversation.id`
 * (not the status id).
 *
 * No messaging window — Mastodon doesn't enforce 24h. Always canReply.
 */
@Injectable()
export class MastodonDmAdapter implements PlatformDmAdapter {
  readonly platform = 'mastodon' as const;
  private readonly logger = new Logger(MastodonDmAdapter.name);

  constructor(private readonly mastodonService: MastodonService) {}

  async listConversations(
    channel: ResolvedChannel,
    since?: Date,
  ): Promise<DmConversationSummary[]> {
    return this.mastodonService.listDirectConversations(channel, since);
  }

  async fetchConversationMessages(
    channel: ResolvedChannel,
    conversationId: string,
    since?: Date,
  ): Promise<FetchedDm[]> {
    return this.mastodonService.fetchDirectConversationMessages(
      channel,
      conversationId,
      since,
    );
  }

  async sendDm(
    channel: ResolvedChannel,
    conversationId: string,
    text: string,
    opts?: DmSendOptions,
  ): Promise<CreatedDm> {
    // Without a chosen status the service answers the conversation's last one.
    if (opts?.replyToPlatformId) {
      return this.mastodonService.sendDirectMessage(
        channel,
        conversationId,
        text,
        { inReplyToId: opts.replyToPlatformId },
      );
    }
    return this.mastodonService.sendDirectMessage(
      channel,
      conversationId,
      text,
    );
  }

  async getReplyWindowState(): Promise<{
    canReply: boolean;
    reason?: string;
    windowExpiresAt?: Date;
  }> {
    return { canReply: true };
  }

  /** Phase 2.3 — Mastodon supports image/video/audio attachments on statuses
   *  (visibility=direct). Four per status; more go as replies in the thread. */
  async sendDmWithAttachments(
    channel: ResolvedChannel,
    conversationId: string,
    text: string,
    attachments: DmAttachmentInput[],
    opts?: DmSendOptions,
  ): Promise<CreatedDm> {
    const files = attachments.map((a) => ({
      url: a.url,
      contentType: a.contentType,
    }));
    // The chosen status is answered by the first status only; any further
    // ones chain to the one before, as today.
    if (opts?.replyToPlatformId) {
      return this.mastodonService.sendDirectMessageWithAttachments(
        channel,
        conversationId,
        text,
        files,
        { inReplyToId: opts.replyToPlatformId },
      );
    }
    return this.mastodonService.sendDirectMessageWithAttachments(
      channel,
      conversationId,
      text,
      files,
    );
  }

  /** Edit our DM's text; its recipients' mentions are kept (see the service). */
  async editDm(
    channel: ResolvedChannel,
    _conversationId: string,
    platformItemId: string,
    text: string,
  ): Promise<void> {
    await this.mastodonService.editDirectMessage(channel, platformItemId, text);
  }

  // Mastodon DMs are statuses (visibility=direct) — same delete endpoint
  // as regular statuses.
  async deleteDm(
    channel: ResolvedChannel,
    _conversationId: string,
    platformItemId: string,
  ): Promise<boolean> {
    const instanceUrl =
      (channel.metadata?.instanceUrl as string | undefined) ??
      (channel.metadata?.instance as string | undefined);
    if (!instanceUrl) {
      throw new Error('Mastodon channel is missing instanceUrl');
    }
    await this.mastodonService.deleteStatus(
      instanceUrl,
      channel.accessToken,
      platformItemId,
    );
    return true;
  }
}
