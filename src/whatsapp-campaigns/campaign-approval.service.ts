// A Member prepares a campaign and asks; an Owner or Admin decides. Saying yes
// is launching it (CampaignLifecycleService).

import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { whatsappCampaigns } from '../drizzle/schema/whatsapp-campaigns.schema';
import { guardedDb } from '../inbox/contacts/contact-errors';
import { RecipientsService } from '../notifications/recipients.service';
import { loadWorkspaceTimezone } from '../planner/lib/workspace-time';
import type { Tx } from './audience.queries';
import { CampaignAudienceService } from './campaign-audience.service';
import { campaignError } from './campaign-errors';
import { recordEvent } from './campaign-events';
import { assertReady } from './campaign-lifecycle.service';
import { CampaignNotifyService } from './campaign-notify.service';
import {
  loadCampaign,
  lockCampaign,
  touch,
  type LoadedCampaign,
  whenOf,
} from './campaign.repository';
import { readyMessages } from './lib/readiness';

@Injectable()
export class CampaignApprovalService {
  private readonly logger = new Logger(CampaignApprovalService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly audience: CampaignAudienceService,
    private readonly recipients: RecipientsService,
    private readonly notify: CampaignNotifyService,
  ) {}

  /** Asks for approval, or asks again after it was sent back. */
  async ask(
    workspaceId: string,
    userId: string,
    id: string,
    i: { note?: string; approverId?: string },
    now: Date = new Date(),
  ): Promise<void> {
    const note = i.note || null;
    await this.guarded('ask', workspaceId, async () => {
      if (i.approverId) {
        const admins = await this.recipients.admins(workspaceId);
        if (!admins.some((a) => a.id === i.approverId)) {
          throw campaignError('APPROVER_NOT_FOUND');
        }
      }
      await this.db.transaction(async (tx) => {
        const { campaign, wa } = await lockCampaign(tx, workspaceId, id);
        if (campaign.status !== 'draft') {
          throw campaignError('CAMPAIGN_NOT_DRAFT');
        }
        if (wa.approval === 'asked') throw campaignError('AWAITING_APPROVAL');
        const loaded = await this.audience.load(tx, workspaceId, id);
        const timeZone = await loadWorkspaceTimezone(tx, workspaceId);
        assertReady(
          {
            channelId: wa.channelId,
            messages: readyMessages(loaded.messages),
            people: loaded.audience.getting.length,
            timeZone,
            when: whenOf(wa, now, timeZone),
          },
          now,
        );
        await set(tx, id, {
          approval: 'asked',
          askedByUserId: userId,
          askedAt: now,
          askNote: note,
          approverUserId: i.approverId ?? null,
          remindedAt: null,
          decidedByUserId: null,
          decidedAt: null,
          decisionNote: null,
        });
        await recordEvent(tx, id, 'asked', {}, userId);
      });
    });
    await this.notify.tell(id, { kind: 'asked', note });
  }

  /** At most once an hour. */
  async remind(workspaceId: string, id: string): Promise<void> {
    const note = await this.guarded('remind', workspaceId, async () => {
      const { campaign, wa } = await loadCampaign(this.db, workspaceId, id);
      if (campaign.status !== 'draft' || wa.approval !== 'asked') {
        throw campaignError('NOT_AWAITING_APPROVAL');
      }
      const marked = await this.db
        .update(whatsappCampaigns)
        .set({ remindedAt: new Date() })
        .where(
          and(
            eq(whatsappCampaigns.campaignId, id),
            eq(whatsappCampaigns.approval, 'asked'),
            sql`coalesce(${whatsappCampaigns.remindedAt}, ${whatsappCampaigns.askedAt}) < now() - interval '1 hour'`,
          ),
        )
        .returning({ id: whatsappCampaigns.campaignId });
      if (marked.length === 0) throw campaignError('REMINDED_RECENTLY');
      return wa.askNote;
    });
    await this.notify.tell(id, { kind: 'reminded', note });
  }

  takeBack(workspaceId: string, userId: string, id: string): Promise<void> {
    return this.decide('takeBack', workspaceId, id, async (tx) => {
      await set(tx, id, { approval: null });
      await recordEvent(tx, id, 'taken_back', {}, userId);
    });
  }

  async sendBack(
    workspaceId: string,
    userId: string,
    id: string,
    note: string,
  ): Promise<void> {
    await this.decide('sendBack', workspaceId, id, async (tx) => {
      await set(tx, id, {
        approval: 'sent_back',
        decidedByUserId: userId,
        decidedAt: new Date(),
        decisionNote: note,
      });
      await recordEvent(tx, id, 'sent_back', {}, userId);
    });
    await this.notify.tell(id, { kind: 'sent_back', note });
  }

  private decide(
    what: string,
    workspaceId: string,
    id: string,
    fn: (tx: Tx, row: LoadedCampaign) => Promise<void>,
  ): Promise<void> {
    return this.guarded(what, workspaceId, () =>
      this.db.transaction(async (tx) => {
        const row = await lockCampaign(tx, workspaceId, id);
        if (row.campaign.status !== 'draft' || row.wa.approval !== 'asked') {
          throw campaignError('NOT_AWAITING_APPROVAL');
        }
        await fn(tx, row);
      }),
    );
  }

  private guarded<T>(
    what: string,
    workspaceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return guardedDb(this.logger, `waCampaign.${what}`, workspaceId, fn);
  }
}

/** Asking, taking back and sending back count as a change: a launch confirmed before it is refused. */
async function set(
  tx: Tx,
  id: string,
  values: Partial<typeof whatsappCampaigns.$inferInsert>,
): Promise<void> {
  await tx
    .update(whatsappCampaigns)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(whatsappCampaigns.campaignId, id));
  await touch(tx, id);
}
