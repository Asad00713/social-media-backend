import { Injectable, Logger } from '@nestjs/common';
import { InboxService } from '../inbox.service';
import { WhatsAppMediaRehostService } from './whatsapp-media-rehost.service';
import { WhatsAppMessageEditsService } from './whatsapp-message-edits.service';
import {
  InboxReactionsService,
  OUR_REACTION_KEY,
} from './inbox-reactions.service';
import {
  parseEchoes,
  parseEchoReactions,
  splitWhatsAppChanges,
} from '../../channels/services/whatsapp-coexistence-webhook.util';

/**
 * `smb_message_echoes`: what the business sent from the Business app on the
 * phone. Each one is stored as OUR message: `fromMe: true`, written by no
 * teammate (`authoredByUserId: null`), authored by the channel itself, as a
 * message sent from Schedura is. An echo is never stored as inbound. Edits,
 * deletions and reactions in the same delivery change existing rows only.
 */
@Injectable()
export class WhatsAppEchoIngestService {
  private readonly logger = new Logger(WhatsAppEchoIngestService.name);

  constructor(
    private readonly inbox: InboxService,
    private readonly rehost: WhatsAppMediaRehostService,
    private readonly edits: WhatsAppMessageEditsService,
    private readonly reactions: InboxReactionsService,
  ) {}

  async ingest(payload: unknown): Promise<void> {
    for (const change of splitWhatsAppChanges(payload)) {
      if (change.field !== 'smb_message_echoes') continue;

      const pnid = change.phoneNumberId;
      const channel = pnid
        ? await this.inbox.findChannelByPlatformAccount('whatsapp', pnid)
        : undefined;
      if (!pnid || !channel) {
        this.logger.warn(
          `No whatsapp channel for phone_number_id=${pnid ?? '(none)'}; dropping echoes`,
        );
        continue;
      }

      for (const echo of parseEchoes(change)) {
        const base = {
          workspaceId: channel.workspaceId,
          channelId: channel.id,
          platform: 'whatsapp' as const,
          conversationId: `${pnid}:${echo.contactKey}`,
          platformItemId: echo.messageId,
          // A reply sent from the phone names the message it answers.
          ...(echo.parentMessageId
            ? { platformParentId: echo.parentMessageId }
            : {}),
          // The channel is the author, as for a message sent from Schedura.
          authorPlatformId: channel.platformAccountId,
          authorHandle: channel.accountName,
          authorDisplayName: channel.accountName,
          fromMe: true,
          authoredByUserId: null,
          platformCreatedAt: echo.timestamp,
          metadata: {
            echo: true,
            ...(echo.location ? { location: echo.location } : {}),
            ...(echo.contact ? { contact: echo.contact } : {}),
          },
        };

        if (echo.media) {
          let file: Awaited<ReturnType<WhatsAppMediaRehostService['rehost']>>;
          try {
            file = await this.rehost.rehost(channel, echo.media);
          } catch (err) {
            this.logger.warn(
              `WhatsApp echo media rehost failed for ${echo.messageId}: ${(err as Error).message}`,
            );
            await this.inbox.upsertDm({
              ...base,
              text: echo.media.caption || '[media unavailable]',
            });
            continue;
          }
          await this.inbox.upsertDm({
            ...base,
            text: echo.media.caption ?? '',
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
        } else if (echo.note) {
          await this.inbox.upsertDm({ ...base, text: echo.note });
        } else if (echo.isText) {
          await this.inbox.upsertDm({ ...base, text: echo.text });
        }
      }

      await this.edits.apply(change);

      // The business reacting on the phone is our reaction.
      for (const r of parseEchoReactions(change)) {
        await this.reactions.applyReaction({
          channelId: channel.id,
          targetPlatformItemId: r.targetId,
          actorKey: OUR_REACTION_KEY,
          emoji: r.emoji,
        });
      }
    }
  }
}
