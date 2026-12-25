import { and, asc, eq, sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import { campaigns } from '../drizzle/schema/campaigns.schema';
import {
  whatsappCampaignMessages,
  whatsappCampaigns,
} from '../drizzle/schema/whatsapp-campaigns.schema';
import { whatsappMessageTemplates } from '../drizzle/schema/whatsapp-templates.schema';
import type { Tx } from './audience.queries';
import { campaignError } from './campaign-errors';
import { firstRepeatTime } from './lib/repeat-times';
import type { ReadyInput } from './lib/readiness';

/** A WhatsApp campaign of this workspace, or 404. */
export async function loadCampaign(
  db: DbType | Tx,
  workspaceId: string,
  id: string,
) {
  const [row] = await db
    .select({ campaign: campaigns, wa: whatsappCampaigns })
    .from(campaigns)
    .innerJoin(
      whatsappCampaigns,
      eq(whatsappCampaigns.campaignId, campaigns.id),
    )
    .where(and(eq(campaigns.id, id), eq(campaigns.workspaceId, workspaceId)))
    .limit(1);
  if (!row) throw campaignError('CAMPAIGN_NOT_FOUND');
  return row;
}

export type LoadedCampaign = Awaited<ReturnType<typeof loadCampaign>>;

/** When a campaign that hasn't been launched would go, for its check. */
export const whenOf = (
  { sendMode, startAt, repeat }: LoadedCampaign['wa'],
  now: Date,
  timeZone: string,
): NonNullable<ReadyInput['when']> => ({
  sendMode,
  startAt,
  repeat: {
    isSet: repeat !== null,
    firstAt: firstRepeatTime(repeat, now, timeZone)?.at ?? null,
  },
});

/** The campaign, locked until the transaction ends: two tabs can't interleave. */
export async function lockCampaign(
  tx: Tx,
  workspaceId: string,
  id: string,
): Promise<LoadedCampaign> {
  await tx.execute(sql`
    SELECT 1 FROM campaigns
     WHERE id = ${id}::uuid AND workspace_id = ${workspaceId}::uuid
       FOR UPDATE`);
  return loadCampaign(tx, workspaceId, id);
}

/** Who makes a change. A Member prepares; an Owner or Admin also sends. */
export interface Editor {
  canBroadcast: boolean;
}

/**
 * For a change of what is sent, to whom or when. Open to all in a draft; to
 * Owners and Admins while it waits for approval, and after it was approved,
 * until its first message.
 */
export async function lockEditable(
  tx: Tx,
  workspaceId: string,
  id: string,
  by: Editor = { canBroadcast: false },
): Promise<LoadedCampaign> {
  const row = await lockCampaign(tx, workspaceId, id);
  const { status } = row.campaign;
  if (status === 'draft') {
    if (row.wa.approval === 'asked' && !by.canBroadcast) {
      throw campaignError('AWAITING_APPROVAL');
    }
    return row;
  }
  const isNotStarted =
    row.wa.lockedAt === null && (status === 'scheduled' || status === 'paused');
  if (!isNotStarted || !by.canBroadcast) {
    throw campaignError('CAMPAIGN_NOT_DRAFT');
  }
  return row;
}

export async function lockDraft(
  tx: Tx,
  workspaceId: string,
  id: string,
): Promise<LoadedCampaign> {
  const row = await lockCampaign(tx, workspaceId, id);
  if (row.campaign.status !== 'draft')
    throw campaignError('CAMPAIGN_NOT_DRAFT');
  return row;
}

export async function touch(tx: Tx, id: string): Promise<void> {
  await tx
    .update(campaigns)
    .set({ updatedAt: new Date() })
    .where(eq(campaigns.id, id));
}

export type LoadedMessage = Awaited<ReturnType<typeof loadMessages>>[number];

/** The campaign's messages in order, each with its template when it has one. */
export function loadMessages(db: DbType | Tx, campaignId: string) {
  return db
    .select({
      message: whatsappCampaignMessages,
      template: whatsappMessageTemplates,
    })
    .from(whatsappCampaignMessages)
    .leftJoin(
      whatsappMessageTemplates,
      eq(whatsappMessageTemplates.id, whatsappCampaignMessages.templateId),
    )
    .where(eq(whatsappCampaignMessages.campaignId, campaignId))
    .orderBy(asc(whatsappCampaignMessages.position));
}
