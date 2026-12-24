// Offers on or off for one person, from their chat: what they asked for, what
// a teammate decides, and undoing it.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { guardedDb } from '../inbox/contacts/contact-errors';
import { campaignError } from './campaign-errors';
import { CampaignSignalsService } from './campaign-signals.service';
import { markStopped, saveStop } from './signal.queries';
import type { ChatOffersDto } from './types/campaign-api.types';

interface Chat {
  wabaId: string;
  /** Every number this chat's person is known by; ours first. */
  phones: string[];
}

@Injectable()
export class CampaignOffersService {
  private readonly logger = new Logger(CampaignOffersService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly signals: CampaignSignalsService,
  ) {}

  get(workspaceId: string, conversationId: string): Promise<ChatOffersDto> {
    return this.guarded('offers', workspaceId, async () => {
      const chat = await this.chat(workspaceId, conversationId);
      const phones = phoneList(chat);
      const [stops, questions] = await Promise.all([
        this.db.execute<{
          how: 'meta' | 'typed' | 'manual';
          at: Date | string;
          message_id: string | null;
        }>(sql`
          SELECT how, stopped_at AS at, message_id FROM whatsapp_marketing_stops
           WHERE waba_id = ${chat.wabaId} AND phone_e164 IN (${phones})
           ORDER BY (how = 'meta') DESC, stopped_at LIMIT 1`),
        this.db.execute<{ id: string; message_id: string }>(sql`
          SELECT id, message_id FROM whatsapp_stop_questions
           WHERE workspace_id = ${workspaceId}::uuid AND answer IS NULL
             AND phone_e164 IN (${phones})
           ORDER BY asked_at`),
      ]);
      const stop = stops.rows[0];
      return {
        stop: stop
          ? {
              how: stop.how,
              at: new Date(stop.at).toISOString(),
              messageId: stop.message_id,
              canUndo: stop.how !== 'meta',
            }
          : null,
        questions: stop
          ? []
          : questions.rows.map((q) => ({ id: q.id, messageId: q.message_id })),
      };
    });
  }

  /** `isOn` false: this person gets no more offers. True undoes it. */
  set(
    workspaceId: string,
    conversationId: string,
    isOn: boolean,
  ): Promise<ChatOffersDto> {
    return this.guarded('setOffers', workspaceId, async () => {
      const chat = await this.chat(workspaceId, conversationId);
      const phones = phoneList(chat);
      if (!isOn) {
        for (const phone of chat.phones) {
          await saveStop(this.db, {
            wabaId: chat.wabaId,
            phone,
            how: 'manual',
            messageId: null,
            at: new Date(),
          });
        }
        return this.get(workspaceId, conversationId);
      }
      await this.db.transaction(async (tx) => {
        const byMeta = await tx.execute(sql`
          SELECT 1 FROM whatsapp_marketing_stops
           WHERE waba_id = ${chat.wabaId} AND how = 'meta' AND phone_e164 IN (${phones})`);
        if (byMeta.rows.length > 0) throw campaignError('STOPPED_IN_WHATSAPP');
        await tx.execute(sql`
          DELETE FROM whatsapp_marketing_stops
           WHERE waba_id = ${chat.wabaId} AND how <> 'meta' AND phone_e164 IN (${phones})`);
        await tx.execute(sql`
          UPDATE whatsapp_campaign_recipients SET stopped_at = NULL
           WHERE workspace_id = ${workspaceId}::uuid AND stopped_at IS NOT NULL
             AND phone_e164 IN (${phones})
             AND campaign_id IN (SELECT campaign_id FROM whatsapp_campaigns
                                  WHERE waba_id = ${chat.wabaId})`);
      });
      return this.get(workspaceId, conversationId);
    });
  }

  /** "Does Omar want no more offers?" */
  answer(
    workspaceId: string,
    userId: string,
    questionId: string,
    answer: 'stop' | 'keep',
  ): Promise<void> {
    return this.guarded('answerStop', workspaceId, async () => {
      // Together: an answer without its stop would never be asked again.
      const campaignId = await this.db.transaction(async (tx) => {
        const res = await tx.execute<{
          campaign_id: string;
          phone: string;
          message_id: string;
          waba_id: string;
          recipient_id: string | null;
        }>(sql`
        UPDATE whatsapp_stop_questions q
           SET answer = ${answer}, answered_by_user_id = ${userId}::uuid, answered_at = now()
          FROM whatsapp_campaigns w
         WHERE q.id = ${questionId}::uuid AND q.workspace_id = ${workspaceId}::uuid
           AND q.answer IS NULL AND w.campaign_id = q.campaign_id
        RETURNING q.campaign_id, q.phone_e164 AS phone, q.message_id, w.waba_id,
          (SELECT r.id FROM whatsapp_campaign_recipients r
            WHERE r.campaign_id = q.campaign_id AND r.phone_e164 = q.phone_e164
            LIMIT 1) AS recipient_id`);
        const q = res.rows[0];
        // Answered already, by a teammate: their answer stands.
        if (!q || answer === 'keep') return null;
        const now = new Date();
        await saveStop(tx, {
          wabaId: q.waba_id,
          phone: q.phone,
          how: 'typed',
          messageId: q.message_id,
          at: now,
        });
        if (q.recipient_id) await markStopped(tx, q.recipient_id, now);
        return q.campaign_id;
      });
      if (campaignId) await this.signals.checkEarlyStop(campaignId);
    });
  }

  private async chat(
    workspaceId: string,
    conversationId: string,
  ): Promise<Chat> {
    const res = await this.db.execute<{
      waba_id: string | null;
      digits: string;
      known: string | null;
    }>(sql`
      SELECT ch.metadata->>'wabaId' AS waba_id,
             split_part(ic.thread_key, ':', 3) AS digits,
             (SELECT r.phone_e164 FROM whatsapp_campaign_recipients r
               WHERE r.workspace_id = ic.workspace_id AND r.thread_key = ic.thread_key
               ORDER BY r.sent_at DESC NULLS LAST LIMIT 1) AS known
        FROM inbox_conversations ic
        JOIN social_media_channels ch ON ch.id = ic.channel_id
       WHERE ic.id = ${conversationId}::uuid AND ic.workspace_id = ${workspaceId}::uuid
         AND ic.platform = 'whatsapp' AND ic.kind = 'dm'`);
    const row = res.rows[0];
    // A person can also be known by an id that is not a number.
    const own = row && /^\d+$/.test(row.digits) ? [`+${row.digits}`] : [];
    const phones = [...new Set([...(row?.known ? [row.known] : []), ...own])];
    if (!row?.waba_id || phones.length === 0) {
      throw campaignError('CHAT_NOT_FOUND');
    }
    return { wabaId: row.waba_id, phones };
  }

  private guarded<T>(
    what: string,
    workspaceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return guardedDb(this.logger, `waCampaign.${what}`, workspaceId, fn);
  }
}

const phoneList = (chat: Chat) =>
  sql`SELECT jsonb_array_elements_text(${JSON.stringify(chat.phones)}::jsonb)`;
