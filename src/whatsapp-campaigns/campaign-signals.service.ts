// What Meta tells us after a message has gone: receipts, replies, people who
// want no more offers, a new daily limit. Applying a webhook twice changes
// nothing, so a failed one is simply read again.

import { Inject, Injectable } from '@nestjs/common';
import type { ParsedWhatsAppStatus } from '../channels/services/whatsapp-webhook.util';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { InboxService } from '../inbox/inbox.service';
import { CampaignAccountService } from './campaign-account.service';
import { CampaignRunService } from './campaign-run.service';
import { readCampaignSignals, type InboundReply } from './lib/campaign-signals';
import { MAX_TRIES, nextTryAt, outcomeOfCode } from './lib/send-outcome';
import { stopMeaningOf } from './lib/stop-words';
import {
  askAboutStop,
  isStoppingEarly,
  markStopped,
  matchReceipt,
  saveFailure,
  savePreference,
  saveReceipt,
  saveReply,
  saveStop,
} from './signal.queries';

const REST_MS = 60_000;

interface SendingNumber {
  id: number;
  workspaceId: string;
  wabaId: string | null;
}

@Injectable()
export class CampaignSignalsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly inbox: InboxService,
    private readonly accounts: CampaignAccountService,
    private readonly runs: CampaignRunService,
  ) {}

  /** `later`: a receipt came before its send was written down; read it again. */
  async apply(
    payload: unknown,
    now: Date = new Date(),
  ): Promise<'done' | 'later'> {
    const signals = readCampaignSignals(payload);
    const numbers = new Map<string, SendingNumber | null>();
    const numberOf = async (pnid: string): Promise<SendingNumber | null> => {
      if (!numbers.has(pnid)) numbers.set(pnid, await this.findNumber(pnid));
      return numbers.get(pnid) ?? null;
    };

    for (const l of signals.limits) {
      await this.accounts.save(l.wabaId, {
        perDay: l.perDay,
        isUnlimited: l.isUnlimited,
      });
    }
    let isLater = false;
    for (const s of signals.receipts) {
      const number = await numberOf(s.phoneNumberId);
      if (!number) continue;
      if (number.wabaId) {
        // When it happened, not when we read it: after a backlog, an old
        // receipt says nothing about someone sent to later.
        const at = s.timestamp < now ? s.timestamp : now;
        await this.accounts.heardFrom(number.wabaId, at);
      }
      if ((await this.receipt(number, s, now)) === 'later') isLater = true;
    }
    for (const r of signals.replies) {
      const number = await numberOf(r.phoneNumberId);
      if (number) await this.reply(number, r);
    }
    for (const p of signals.preferences) {
      for (const id of await savePreference(this.db, p)) {
        await this.checkEarlyStop(id);
      }
    }
    return isLater ? 'later' : 'done';
  }

  private async findNumber(pnid: string): Promise<SendingNumber | null> {
    // One number is one channel (see WhatsAppDeliveryStatusService).
    const channel = await this.inbox.findChannelByPlatformAccount(
      'whatsapp',
      pnid,
    );
    if (!channel) return null;
    const waba: unknown = channel.metadata?.wabaId;
    return {
      id: channel.id,
      workspaceId: channel.workspaceId,
      wabaId: typeof waba === 'string' && waba ? waba : null,
    };
  }

  private async receipt(
    number: SendingNumber,
    s: ParsedWhatsAppStatus,
    now: Date,
  ): Promise<'done' | 'later'> {
    const person = await matchReceipt(this.db, {
      workspaceId: number.workspaceId,
      channelId: number.id,
      messageId: s.messageId,
      tag: s.tag,
      recipient: s.recipientId,
    });
    if (person === 'later') return 'later';
    if (!person) return 'done';
    if (s.status !== 'failed') {
      await saveReceipt(this.db, {
        id: person.id,
        messageId: s.messageId,
        recipient: s.recipientId,
        state: s.status,
        at: s.timestamp,
      });
      return 'done';
    }

    const code = s.errors[0]?.code ?? null;
    const outcome = outcomeOfCode(code);
    const base = {
      id: person.id,
      campaignId: person.campaignId,
      messageId: s.messageId,
      code,
      at: s.timestamp,
    };
    const failed = {
      ...base,
      state: 'failed' as const,
      nextTryAt: null,
      isUncounted: false,
    };
    const waiting = { ...base, state: 'waiting' as const, reason: null };
    if (outcome.kind === 'failed') {
      const isSaved = await saveFailure(this.db, {
        ...failed,
        reason: outcome.reason,
      });
      if (isSaved && outcome.reason === 'opted_out' && number.wabaId) {
        await saveStop(this.db, {
          wabaId: number.wabaId,
          phone: person.phone,
          how: 'meta',
          messageId: null,
          at: s.timestamp,
        });
      }
    } else if (!person.isOpen || person.attempts >= MAX_TRIES) {
      await saveFailure(this.db, {
        ...failed,
        reason: outcome.kind === 'pause' ? 'other' : 'temporary',
      });
    } else if (outcome.kind === 'pause') {
      await saveFailure(this.db, {
        ...waiting,
        nextTryAt: null,
        isUncounted: true,
      });
    } else {
      await saveFailure(this.db, {
        ...waiting,
        nextTryAt:
          outcome.kind === 'retry'
            ? nextTryAt(person.attempts, now)
            : new Date(now.getTime() + REST_MS),
        isUncounted: outcome.kind === 'wait',
      });
    }
    if (outcome.kind === 'pause') {
      await this.runs.pause(
        person.campaignId,
        {
          reason: outcome.reason,
          code: outcome.code,
          messageId: person.messageId,
        },
        now,
      );
    }
    return 'done';
  }

  private async reply(number: SendingNumber, r: InboundReply): Promise<void> {
    const person = await saveReply(this.db, {
      workspaceId: number.workspaceId,
      channelId: number.id,
      from: r.from,
      answersId: r.answersId,
      at: r.at,
    });
    if (!person) return;
    const { phone, wabaId, campaignId } = person;
    const meaning = stopMeaningOf(r.text);
    if (meaning === 'maybe') {
      await askAboutStop(this.db, {
        workspaceId: number.workspaceId,
        channelId: number.id,
        campaignId,
        phone,
        wabaId,
        messageId: r.messageId,
        at: r.at,
      });
    } else if (meaning === 'stop') {
      await saveStop(this.db, {
        wabaId,
        phone,
        how: 'typed',
        messageId: r.messageId,
        at: r.at,
      });
      await markStopped(this.db, person.id, r.at);
      await this.checkEarlyStop(campaignId);
    }
  }

  async checkEarlyStop(campaignId: string): Promise<void> {
    if (await isStoppingEarly(this.db, campaignId)) {
      await this.runs.pause(campaignId, { reason: 'early_stop' });
    }
  }
}
