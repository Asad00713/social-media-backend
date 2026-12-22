import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InstagramService } from '../../channels/services/instagram.service';
import type {
  PlatformDmAdapter,
  ResolvedChannel,
  FetchedDm,
  CreatedDm,
  DmConversationSummary,
  DmAttachmentInput,
  DmSendOptions,
} from './inbox-adapter.interface';

/** The reply argument, present only when there is one: calls without a reply stay as before. */
const replyToMidArg = (mid?: string): [] | [string] => (mid ? [mid] : []);

export const INSTAGRAM_PDF_ONLY =
  'Instagram only takes PDF documents. Send this file as a PDF, or share a link to it.';

/** By its type, or by its `.pdf` name when the type is unknown (a scheduled send stores none). */
const isPdf = (contentType: string, url: string): boolean =>
  /^application\/pdf(;.*)?$/i.test(contentType.trim()) ||
  /\.pdf$/i.test(new URL(url, 'https://x').pathname);

/**
 * Instagram Direct DM adapter.
 *
 * Conversation id format: thread_id returned by the IG Conversations endpoint.
 * Messaging window: IG enforces 24h standard messaging same as FB.
 */
@Injectable()
export class InstagramDmAdapter implements PlatformDmAdapter {
  readonly platform = 'instagram' as const;
  private readonly logger = new Logger(InstagramDmAdapter.name);

  constructor(private readonly instagramService: InstagramService) {}

  async listConversations(
    channel: ResolvedChannel,
    since?: Date,
  ): Promise<DmConversationSummary[]> {
    return this.instagramService.listDmConversations(
      channel.platformAccountId,
      channel.accessToken,
      since,
    );
  }

  async fetchConversationMessages(
    channel: ResolvedChannel,
    conversationId: string,
    since?: Date,
    knownThreadId?: string,
  ): Promise<FetchedDm[]> {
    return this.instagramService.fetchDmThread(
      channel.platformAccountId,
      channel.accessToken,
      conversationId,
      since,
      knownThreadId,
    );
  }

  async sendDm(
    channel: ResolvedChannel,
    conversationId: string,
    text: string,
    opts?: DmSendOptions,
  ): Promise<CreatedDm> {
    return this.instagramService.sendDirectMessage(
      channel.platformAccountId,
      channel.accessToken,
      conversationId,
      text,
      ...replyToMidArg(opts?.replyToPlatformId),
    );
  }

  /** Phase 2.3 — IG Direct supports image/video/audio attachments. One per
   *  message (IG limit); additional attachments chunked as separate messages. */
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
    // Instagram takes a document only as a PDF ("file" attachment). Refuse
    // any other before the first message goes, so nothing half-sends.
    if (
      attachments.some((a) => a.kind === 'file' && !isPdf(a.contentType, a.url))
    ) {
      throw new BadRequestException(INSTAGRAM_PDF_ONLY);
    }
    const mapKind = (
      k: DmAttachmentInput['kind'],
    ): 'image' | 'video' | 'audio' | 'file' =>
      k === 'voice' || k === 'audio'
        ? 'audio'
        : k === 'video'
          ? 'video'
          : k === 'file'
            ? 'file'
            : 'image';

    const [first, ...rest] = attachments;
    const created = await this.instagramService.sendDirectAttachmentMessage(
      channel.platformAccountId,
      channel.accessToken,
      conversationId,
      { kind: mapKind(first.kind), url: first.url },
      text,
      // The reply rides on the first message only; the rest are not replies.
      ...replyToMidArg(opts?.replyToPlatformId),
    );

    // The row is stored under the first message; the text and these are
    // aliases.
    const aliases = [...(created.platformAliasIds ?? [])];
    for (const att of rest) {
      const more = await this.instagramService.sendDirectAttachmentMessage(
        channel.platformAccountId,
        channel.accessToken,
        conversationId,
        { kind: mapKind(att.kind), url: att.url },
      );
      if (more?.platformItemId) aliases.push(more.platformItemId);
    }

    return aliases.length > 0
      ? { ...created, platformAliasIds: aliases }
      : created;
  }

  /**
   * Phase 2.3 — Instagram does not expose a DM delete API for third-party apps.
   * The platform deletion is user-initiated via the IG app only. We throw a
   * clear error so the inbox service surfaces it as a friendly toast.
   */
  async deleteDm(): Promise<boolean> {
    throw new Error(
      'Instagram does not allow deleting DMs via API. Open the Instagram app to remove the message.',
    );
  }

  /** Set or remove (`emoji: null`) our reaction on a message. */
  async reactToDm(
    channel: ResolvedChannel,
    conversationId: string,
    platformItemId: string,
    emoji: string | null,
  ): Promise<void> {
    await this.instagramService.setDirectReaction(
      channel.platformAccountId,
      channel.accessToken,
      conversationId,
      platformItemId,
      emoji,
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
        reason: 'No message from this user yet. They must message you first.',
      };
    }
    const windowMs = 24 * 60 * 60 * 1000;
    const expiresAt = new Date(lastIncomingAt.getTime() + windowMs);
    if (Date.now() > expiresAt.getTime()) {
      return {
        canReply: false,
        reason:
          '24-hour reply window expired. The user must message you again to reopen the conversation.',
        windowExpiresAt: expiresAt,
      };
    }
    return { canReply: true, windowExpiresAt: expiresAt };
  }
}
