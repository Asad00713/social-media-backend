import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import { socialMediaChannels } from '../../drizzle/schema/channels.schema';
import { inboxItems } from '../../drizzle/schema/inbox.schema';
import type { TemplateMessageMeta } from '../../whatsapp-templates/types/send-contract';
import { errName } from '../contacts/contact-errors';
import type { DeliveryInfo } from '../conversations/dto/contract';
import { ConversationSyncService } from '../conversations/services/conversation-sync.service';
import { InboxRealtimeService } from '../conversations/services/inbox-realtime.service';
import { applyDelivery } from '../repositories/delivery-status.repository';

export interface CampaignChatMessage {
  /** Meta's id of the message. */
  messageId: string;
  /** Meta's id of the person, digits only. */
  waId: string;
  name: string | null;
  sentAt: Date;
  text: string;
  template: TemplateMessageMeta;
}

/**
 * Writes a campaign's messages into the Inbox: each is an ordinary message of
 * ours in that person's chat, with the campaign's name on it. It is never
 * unread and notifies nobody. Writing the same message twice changes nothing.
 */
@Injectable()
export class WhatsAppCampaignMessagesService {
  private readonly logger = new Logger(WhatsAppCampaignMessagesService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly sync: ConversationSyncService,
    private readonly realtime: InboxRealtimeService,
  ) {}

  /**
   * The chat each message landed in, by `messageId`. Open screens hear of it
   * from `announce`, once the caller has tied the chats to its campaign.
   */
  async record(i: {
    workspaceId: string;
    channelId: number;
    phoneNumberId: string;
    campaign: { id: string; name: string };
    authorUserId: string | null;
    messages: CampaignChatMessage[];
  }): Promise<Map<string, string>> {
    const chats = new Map<string, string>();
    if (i.messages.length === 0) return chats;
    const [channel] = await this.db
      .select()
      .from(socialMediaChannels)
      .where(eq(socialMediaChannels.id, i.channelId));
    if (!channel) return chats;

    const rows = await this.db
      .insert(inboxItems)
      .values(
        i.messages.map((m) => ({
          workspaceId: i.workspaceId,
          channelId: i.channelId,
          platform: 'whatsapp' as const,
          type: 'dm' as const,
          platformItemId: m.messageId,
          conversationId: `${i.phoneNumberId}:${m.waId}`,
          authorPlatformId: channel.platformAccountId,
          authorHandle:
            channel.username?.replace(/^@+/, '').trim() || channel.accountName,
          authorDisplayName: channel.accountName,
          authorAvatarUrl: channel.profilePictureUrl,
          text: m.text,
          status: 'replied' as const,
          fromMe: true,
          platformCreatedAt: m.sentAt,
          authoredByUserId: i.authorUserId,
          metadata: {
            template: m.template,
            delivery: {
              state: 'sent',
              at: m.sentAt.toISOString(),
              error: null,
            },
            // Names the chat until the person writes back.
            recipient: { handle: `+${m.waId}`, name: m.name },
            campaign: i.campaign,
          },
        })),
      )
      // A repeat only reads the row back; its receipts stay.
      .onConflictDoUpdate({
        target: [inboxItems.channelId, inboxItems.platformItemId],
        set: { updatedAt: sql`now()` },
      })
      .returning({
        messageId: inboxItems.platformItemId,
        threadKey: inboxItems.threadKey,
      });

    for (const { messageId, threadKey } of rows) {
      if (!threadKey) continue;
      try {
        await this.sync.syncThread(
          i.workspaceId,
          threadKey,
          { kind: 'refresh' },
          new Date(),
          { isQuiet: true },
        );
        chats.set(messageId, threadKey);
      } catch (err) {
        // Without its chat the message is written again by the next sweep.
        this.logger.warn(
          `Campaign ${i.campaign.id}: a chat could not be updated (${errName(err)})`,
        );
      }
    }
    return chats;
  }

  /** Open Inboxes read their lists again. */
  announce(workspaceId: string): void {
    this.realtime.conversationsChanged(workspaceId);
  }

  /** A receipt that arrived before its message was in the Inbox. */
  async deliver(
    channelId: number,
    messageId: string,
    delivery: DeliveryInfo,
  ): Promise<void> {
    await applyDelivery(this.db, { channelId, messageId, delivery });
  }
}
