import { Injectable, Logger } from '@nestjs/common';
import { InboxService } from '../inbox.service';
import { ChannelService } from '../../channels/services/channel.service';
import { WhatsAppService } from '../../channels/services/whatsapp.service';
import { CloudflareR2Service } from '../../media/cloudflare-r2.service';
import { parseWhatsAppMessages } from '../../channels/services/whatsapp-webhook.util';
import { WhatsAppContactsRepository } from '../repositories/whatsapp-contacts.repository';

@Injectable()
export class WhatsAppIngestService {
  private readonly logger = new Logger(WhatsAppIngestService.name);

  constructor(
    private readonly inbox: InboxService,
    private readonly channelService: ChannelService,
    private readonly whatsapp: WhatsAppService,
    private readonly r2: CloudflareR2Service,
    private readonly contacts: WhatsAppContactsRepository,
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
        authorPlatformId: m.fromWaId,
        authorHandle: m.fromWaId ? `+${m.fromWaId}` : undefined,
        // The name saved in the Business app wins over the profile name.
        authorDisplayName:
          namesByChannel.get(channel.id)?.get(m.fromWaId) ??
          m.authorName ??
          `+${m.fromWaId}`,
        fromMe: false,
        platformCreatedAt: m.timestamp,
        metadata: m.referral ? { referral: m.referral } : undefined,
      };

      if (m.media) {
        try {
          const accessToken = await this.channelService.getAccessToken(
            channel.id,
            channel.workspaceId,
          );
          const { buffer, contentType } = await this.whatsapp.downloadMedia(
            accessToken,
            m.media.mediaId,
          );
          // No 'audio' R2 kind — audio shares the 'voice' prefix/limits.
          const r2Kind =
            m.media.kind === 'audio' ? 'voice' : m.media.kind;
          const { publicUrl } = await this.r2.uploadBuffer({
            kind: r2Kind,
            workspaceId: channel.workspaceId,
            buffer,
            contentType: m.media.mimeType ?? contentType,
            filename: m.media.filename ?? `whatsapp-${m.media.mediaId}`,
          });
          await this.inbox.upsertDm({
            ...base,
            text: m.media.caption ?? '',
            attachments: [
              {
                kind: m.media.kind,
                url: publicUrl,
                contentType: m.media.mimeType ?? contentType,
              },
            ],
          });
        } catch (err) {
          this.logger.warn(
            `WhatsApp media rehost failed for ${m.messageId}: ${(err as Error).message}`,
          );
          await this.inbox.upsertDm({
            ...base,
            text: m.media.caption || '[media unavailable]',
          });
        }
      } else if (m.note) {
        await this.inbox.upsertDm({ ...base, text: m.note });
      } else if (m.isText) {
        await this.inbox.upsertDm({ ...base, text: m.text });
      }
    }
  }
}
