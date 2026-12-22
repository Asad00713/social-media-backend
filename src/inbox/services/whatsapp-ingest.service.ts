import { Injectable, Logger } from '@nestjs/common';
import { InboxService } from '../inbox.service';
import {
  parseWhatsAppMessages,
  parseWhatsAppReactions,
  type ParsedWhatsAppMessage,
} from '../../channels/services/whatsapp-webhook.util';
import { splitWhatsAppChanges } from '../../channels/services/whatsapp-coexistence-webhook.util';
import { WhatsAppContactsRepository } from '../repositories/whatsapp-contacts.repository';
import { WhatsAppMediaRehostService } from './whatsapp-media-rehost.service';
import { WhatsAppMessageEditsService } from './whatsapp-message-edits.service';
import { InboxReactionsService } from './inbox-reactions.service';

/**
 * The metadata of an inbound row: the ad referral, and the location / contact
 * card it carries. Undefined when there is none of them.
 */
function metadataOf(
  m: ParsedWhatsAppMessage,
): Record<string, unknown> | undefined {
  const metadata: Record<string, unknown> = {
    ...(m.referral ? { referral: m.referral } : {}),
    ...(m.location ? { location: m.location } : {}),
    ...(m.contact ? { contact: m.contact } : {}),
  };
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

@Injectable()
export class WhatsAppIngestService {
  private readonly logger = new Logger(WhatsAppIngestService.name);

  constructor(
    private readonly inbox: InboxService,
    private readonly contacts: WhatsAppContactsRepository,
    private readonly rehost: WhatsAppMediaRehostService,
    private readonly edits: WhatsAppMessageEditsService,
    private readonly reactions: InboxReactionsService,
  ) {}

  async ingest(payload: any): Promise<void> {
    const messages = parseWhatsAppMessages(payload);
    // One lookup per channel per payload, not one per message.
    const namesByChannel = new Map<number, Map<string, string>>();
    const channelOf = new Map<
      string,
      Awaited<ReturnType<InboxService['findChannelByPlatformAccount']>>
    >();
    for (const m of messages) {
      if (!channelOf.has(m.phoneNumberId)) {
        channelOf.set(
          m.phoneNumberId,
          await this.inbox.findChannelByPlatformAccount(
            'whatsapp',
            m.phoneNumberId,
          ),
        );
      }
    }
    const keysByChannel = new Map<number, Set<string>>();
    for (const m of messages) {
      const channel = channelOf.get(m.phoneNumberId);
      if (!channel || !m.fromWaId) continue;
      const keys = keysByChannel.get(channel.id) ?? new Set<string>();
      keys.add(m.fromWaId);
      keysByChannel.set(channel.id, keys);
    }
    for (const [channelId, keys] of keysByChannel) {
      try {
        namesByChannel.set(
          channelId,
          await this.contacts.namesFor(channelId, [...keys]),
        );
      } catch (err) {
        // A name is a nicety: never lose the message because it failed.
        this.logger.warn(
          `WhatsApp contact names unavailable for channel ${channelId}: ${(err as Error).message}`,
        );
      }
    }

    for (const m of messages) {
      // Single-channel resolution is intentional here (no cross-workspace
      // fan-out): WhatsApp phone numbers are enforced globally unique at connect
      // time — Embedded Signup rejects a phone_number_id another workspace
      // already owns — so a number maps to exactly one channel. Fanning out would
      // also re-download the same media per channel for zero benefit.
      const channel = channelOf.get(m.phoneNumberId);
      if (!channel) {
        this.logger.warn(
          `No whatsapp channel for phone_number_id=${m.phoneNumberId}; dropping message ${m.messageId}`,
        );
        continue;
      }

      const base = {
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        platform: 'whatsapp' as const,
        conversationId: `${m.phoneNumberId}:${m.fromWaId}`,
        platformItemId: m.messageId,
        // A reply names the message it answers; the timeline quotes it.
        ...(m.parentMessageId ? { platformParentId: m.parentMessageId } : {}),
        authorPlatformId: m.fromWaId,
        authorHandle: m.fromWaId ? `+${m.fromWaId}` : undefined,
        // The name saved in the Business app wins over the profile name.
        authorDisplayName:
          namesByChannel.get(channel.id)?.get(m.fromWaId) ??
          m.authorName ??
          `+${m.fromWaId}`,
        fromMe: false,
        platformCreatedAt: m.timestamp,
        metadata: metadataOf(m),
      };

      if (m.media) {
        let file: Awaited<ReturnType<WhatsAppMediaRehostService['rehost']>>;
        try {
          file = await this.rehost.rehost(channel, m.media);
        } catch (err) {
          this.logger.warn(
            `WhatsApp media rehost failed for ${m.messageId}: ${(err as Error).message}`,
          );
          await this.inbox.upsertDm({
            ...base,
            text: m.media.caption || '[media unavailable]',
          });
          continue;
        }
        await this.inbox.upsertDm({
          ...base,
          text: m.media.caption ?? '',
          attachments: [
            {
              kind: file.kind,
              url: file.url,
              contentType: file.contentType,
              name: file.name,
              size: file.size,
            },
          ],
        });
      } else if (m.note) {
        await this.inbox.upsertDm({ ...base, text: m.note });
      } else if (m.isText) {
        await this.inbox.upsertDm({ ...base, text: m.text });
      }
    }

    // A customer editing or deleting a message changes the row we hold; it
    // never creates one.
    for (const change of splitWhatsAppChanges(payload)) {
      if (change.field === 'messages') await this.edits.apply(change);
    }

    // A reaction changes the message it names, under the customer's key; a
    // removal (no emoji) clears theirs only. Same single-channel resolution
    // as the messages above.
    for (const r of parseWhatsAppReactions(payload)) {
      if (!channelOf.has(r.phoneNumberId)) {
        channelOf.set(
          r.phoneNumberId,
          await this.inbox.findChannelByPlatformAccount(
            'whatsapp',
            r.phoneNumberId,
          ),
        );
      }
      const channel = channelOf.get(r.phoneNumberId);
      if (!channel) continue;
      await this.reactions.applyReaction({
        channelId: channel.id,
        targetPlatformItemId: r.targetId,
        actorKey: r.from,
        emoji: r.emoji,
      });
    }
  }
}
