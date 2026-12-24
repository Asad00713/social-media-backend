// What we know of a WhatsApp account at Meta: its daily limit, the portfolio
// it shares that limit with, and whether it can be billed. A failed read keeps
// what was known before.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { ChannelService } from '../channels/services/channel.service';
import { WhatsAppService } from '../channels/services/whatsapp.service';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { errName } from '../inbox/contacts/contact-errors';
import { WhatsAppNewMessageService } from '../inbox/whatsapp-new-message/whatsapp-new-message.service';

const OWNER_TTL_MS = 60 * 60_000;

export interface AccountOwner {
  businessId: string | null;
  hasFunding: boolean | null;
}

@Injectable()
export class CampaignAccountService {
  private readonly logger = new Logger(CampaignAccountService.name);
  private readonly owners = new Map<
    string,
    { at: number; value: AccountOwner }
  >();

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly channels: ChannelService,
    private readonly whatsapp: WhatsAppService,
    private readonly numbers: WhatsAppNewMessageService,
  ) {}

  /** Never throws. */
  async refresh(i: {
    workspaceId: string;
    channelId: number;
    wabaId: string;
  }): Promise<void> {
    const [owner, limit] = await Promise.all([
      this.owner(i),
      this.numbers
        .health(i.workspaceId, i.channelId)
        .then((h) => h.limit)
        .catch(() => null), // logged there
    ]);
    const isKnown =
      limit !== null && (limit.isUnlimited || limit.perDay !== null);
    try {
      await this.save(i.wabaId, {
        limitKey: owner.businessId ? `business:${owner.businessId}` : null,
        ...(isKnown
          ? { perDay: limit.perDay, isUnlimited: limit.isUnlimited }
          : {}),
      });
    } catch (err) {
      this.logger.warn(`Account limit not saved (${errName(err)})`);
    }
  }

  async owner(i: {
    workspaceId: string;
    channelId: number;
    wabaId: string;
  }): Promise<AccountOwner> {
    const hit = this.owners.get(i.wabaId);
    if (hit && Date.now() - hit.at < OWNER_TTL_MS) return hit.value;
    try {
      const token = await this.channels.getAccessToken(
        i.channelId,
        i.workspaceId,
      );
      const value = await this.whatsapp.getWabaOwner(token, i.wabaId);
      this.owners.set(i.wabaId, { at: Date.now(), value });
      return value;
    } catch {
      return { businessId: null, hasFunding: null };
    }
  }

  /** Only what is given changes. */
  async save(
    wabaId: string,
    i: {
      limitKey?: string | null;
      perDay?: number | null;
      isUnlimited?: boolean;
    },
  ): Promise<void> {
    const hasLimit = i.isUnlimited !== undefined;
    await this.db.execute(sql`
      INSERT INTO whatsapp_accounts (waba_id, limit_key, per_day, is_unlimited)
      VALUES (${wabaId}, ${i.limitKey ?? null}, ${i.perDay ?? null}::int,
              ${i.isUnlimited ?? false})
      ON CONFLICT (waba_id) DO UPDATE SET
        limit_key = COALESCE(EXCLUDED.limit_key, whatsapp_accounts.limit_key),
        per_day = CASE WHEN ${hasLimit} THEN EXCLUDED.per_day ELSE whatsapp_accounts.per_day END,
        is_unlimited = CASE WHEN ${hasLimit} THEN EXCLUDED.is_unlimited ELSE whatsapp_accounts.is_unlimited END,
        updated_at = now()`);
  }

  /** Meta's receipts reach us. Written at most once a minute. */
  async heardFrom(wabaId: string, now: Date): Promise<void> {
    await this.db.execute(sql`
      INSERT INTO whatsapp_accounts (waba_id, last_receipt_at)
      VALUES (${wabaId}, ${now.toISOString()}::timestamptz)
      ON CONFLICT (waba_id) DO UPDATE SET last_receipt_at = EXCLUDED.last_receipt_at
       WHERE whatsapp_accounts.last_receipt_at IS NULL
          OR whatsapp_accounts.last_receipt_at < EXCLUDED.last_receipt_at - interval '1 minute'`);
  }
}
