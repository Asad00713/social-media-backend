// Puts a campaign's messages into the Inbox, right after Meta took them and
// again from the minute's sweep for any that were missed.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq, inArray, sql } from 'drizzle-orm';
import type { ChannelResponseDto } from '../channels/dto/channel.dto';
import { ChannelService } from '../channels/services/channel.service';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { contacts } from '../drizzle/schema/contacts.schema';
import {
  whatsappCampaignRecipients,
  type WhatsAppCampaignRecipient,
} from '../drizzle/schema/whatsapp-campaigns.schema';
import {
  whatsappMessageTemplates,
  type WhatsAppMessageTemplate,
} from '../drizzle/schema/whatsapp-templates.schema';
import { errName } from '../inbox/contacts/contact-errors';
import {
  WhatsAppCampaignMessagesService,
  type CampaignChatMessage,
} from '../inbox/services/whatsapp-campaign-messages.service';
import { renderTemplateMessage } from '../whatsapp-templates/lib/template-send';
import { phoneNumberIdOf } from '../whatsapp-templates/waba-resolver.service';
import {
  loadCampaign,
  loadMessages,
  type LoadedCampaign,
} from './campaign.repository';
import { resolveValues } from './lib/value-rules';
import type { MessageRules } from './types/message-rules';

const HEAL_BATCH = 200;

export interface SentPerson {
  recipientId: string;
  messageId: string;
  waId: string | null;
  phone: string;
  name: string | null;
  email: string | null;
  sentAt: Date;
}

@Injectable()
export class CampaignChatsService {
  private readonly logger = new Logger(CampaignChatsService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly inbox: WhatsAppCampaignMessagesService,
    private readonly channels: ChannelService,
  ) {}

  /** Never throws: the message has gone, and the sweep writes it later. */
  async write(
    { campaign, wa }: LoadedCampaign,
    channel: ChannelResponseDto,
    template: WhatsAppMessageTemplate,
    rules: MessageRules,
    people: SentPerson[],
  ): Promise<void> {
    if (people.length === 0) return;
    try {
      const messages = people.map((p): CampaignChatMessage => {
        const { text, meta } = renderTemplateMessage(
          template,
          resolveValues(rules, p, template.language),
        );
        return {
          messageId: p.messageId,
          waId: p.waId ?? p.phone.slice(1),
          name: p.name,
          sentAt: p.sentAt,
          text,
          template: meta,
        };
      });
      const chats = await this.inbox.record({
        workspaceId: campaign.workspaceId,
        channelId: channel.id,
        phoneNumberId: phoneNumberIdOf(channel),
        campaign: { id: campaign.id, name: campaign.name },
        authorUserId: wa.launchedByUserId,
        messages,
      });
      const rows = [...chats].map(([m, t]) => ({ m, t }));
      if (rows.length === 0) return;
      await this.db.execute(sql`
        UPDATE whatsapp_campaign_recipients r SET thread_key = g.t
          FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS g(m text, t text)
         WHERE r.meta_message_id = g.m`);
      await this.catchUp(channel.id, people);
      // Last: an open Inbox reads at once, and must find the campaign's name.
      this.inbox.announce(campaign.workspaceId);
    } catch (err) {
      this.logger.warn(
        `Campaign ${campaign.id}: chats not written yet (${errName(err)})`,
      );
    }
  }

  /** Messages that went and have no chat: a crash or a failed write. */
  async heal(now: Date = new Date()): Promise<void> {
    const res = await this.db.execute<{
      campaign_id: string;
      workspace_id: string;
      template_id: string;
      message_id: string;
      ids: string[];
    }>(sql`
      SELECT campaign_id, workspace_id, template_id, message_id, to_jsonb(array_agg(id)) AS ids
        FROM (SELECT r.id, r.campaign_id, r.workspace_id, r.template_id, r.message_id
                FROM whatsapp_campaign_recipients r
                JOIN whatsapp_campaigns w ON w.campaign_id = r.campaign_id
                 AND w.channel_id IS NOT NULL
               WHERE r.thread_key IS NULL AND r.sent_at IS NOT NULL
                 AND r.meta_message_id IS NOT NULL AND r.template_id IS NOT NULL
                 AND r.sent_at < ${now.toISOString()}::timestamptz - interval '1 minute'
                 AND r.sent_at > ${now.toISOString()}::timestamptz - interval '2 days'
               ORDER BY r.sent_at LIMIT ${HEAL_BATCH}::int) missed
       GROUP BY 1, 2, 3, 4`);
    for (const g of res.rows) {
      const loaded = await loadCampaign(this.db, g.workspace_id, g.campaign_id);
      const channel = (
        await this.channels.getWorkspaceChannels(g.workspace_id, {
          platform: 'whatsapp',
        })
      ).find((c) => Number(c.id) === loaded.wa.channelId);
      const [template] = await this.db
        .select()
        .from(whatsappMessageTemplates)
        .where(eq(whatsappMessageTemplates.id, g.template_id));
      const mine = (await loadMessages(this.db, g.campaign_id)).find(
        (m) => m.message.id === g.message_id,
      );
      if (!channel || !template || !mine) continue;
      const rows = await this.db
        .select({ r: whatsappCampaignRecipients, email: contacts.email })
        .from(whatsappCampaignRecipients)
        .leftJoin(
          contacts,
          eq(contacts.id, whatsappCampaignRecipients.contactId),
        )
        .where(inArray(whatsappCampaignRecipients.id, g.ids));
      // The words each person got, also when they were changed for the rest.
      const byRules = new Map<MessageRules, SentPerson[]>();
      for (const { r, email } of rows) {
        const claimedAt = (r.claimedAt ?? r.sentAt!).toISOString();
        const rules =
          mine.message.earlier.find((e) => claimedAt < e.until)?.rules ??
          mine.message.rules;
        byRules.set(rules, [
          ...(byRules.get(rules) ?? []),
          {
            recipientId: r.id,
            messageId: r.metaMessageId!,
            waId: r.waId,
            phone: r.phoneE164,
            name: r.name,
            email,
            sentAt: r.sentAt!,
          },
        ]);
      }
      for (const [rules, people] of byRules) {
        await this.write(loaded, channel, template, rules, people);
      }
    }
  }

  /** Receipts that came before the message was in the Inbox. */
  private async catchUp(
    channelId: number,
    people: SentPerson[],
  ): Promise<void> {
    const rows = await this.db
      .select()
      .from(whatsappCampaignRecipients)
      .where(
        inArray(
          whatsappCampaignRecipients.id,
          people.map((p) => p.recipientId),
        ),
      );
    for (const r of rows) {
      const known = lastReceiptOf(r);
      if (!known || !r.metaMessageId) continue;
      await this.inbox.deliver(channelId, r.metaMessageId, known);
    }
  }
}

function lastReceiptOf(r: WhatsAppCampaignRecipient) {
  if (r.readAt)
    return { state: 'read' as const, at: r.readAt.toISOString(), error: null };
  if (r.deliveredAt)
    return {
      state: 'delivered' as const,
      at: r.deliveredAt.toISOString(),
      error: null,
    };
  return null;
}
