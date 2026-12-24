// Drafts of WhatsApp campaigns: the number, the message, when it goes.
// Who gets it is CampaignAudienceService's. Nothing here sends anything.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import type { ChannelResponseDto } from '../channels/dto/channel.dto';
import { ChannelService } from '../channels/services/channel.service';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { campaigns } from '../drizzle/schema/campaigns.schema';
import {
  whatsappCampaignMessages,
  whatsappCampaigns,
  type QuietHours,
  type WaSendMode,
  type WhatsAppCampaignMessage,
} from '../drizzle/schema/whatsapp-campaigns.schema';
import type { WhatsAppMessageTemplate } from '../drizzle/schema/whatsapp-templates.schema';
import { guardedDb } from '../inbox/contacts/contact-errors';
import { loadWorkspaceTimezone } from '../planner/lib/workspace-time';
import {
  previewOf,
  toTemplateLanguage,
  type PresentCtx,
} from '../whatsapp-templates/lib/template-presenter';
import {
  effectiveTemplateType,
  sendSupport,
} from '../whatsapp-templates/lib/template-send';
import { toUiStatus } from '../whatsapp-templates/lib/template-status';
import { TemplateReadService } from '../whatsapp-templates/template-read.service';
import { WabaResolver } from '../whatsapp-templates/waba-resolver.service';
import { templateError } from '../whatsapp-templates/whatsapp-template-errors';
import { findTemplateById } from '../whatsapp-templates/whatsapp-template-lookup';
import type { Tx } from './audience.queries';
import { loadApproval } from './campaign-approval.queries';
import { campaignError } from './campaign-errors';
import {
  loadCampaign,
  loadMessages,
  lockDraft,
  lockEditable,
  touch,
  type Editor,
} from './campaign.repository';
import { messageIssues } from './lib/value-rules';
import type {
  CampaignMessageDto,
  CampaignTemplateDto,
  WhatsAppCampaignDto,
} from './types/campaign-api.types';
import type { MessageRules } from './types/message-rules';

const NAME_MAX = 255;
const EMPTY_RULES: MessageRules = { blanks: [] };

interface SendingNumber {
  channelId: number;
  wabaId: string;
}

export interface CampaignPatch {
  name?: string;
  channelId?: number;
  /** Agrees to lose the message when the number is of another account. */
  clearMessage?: boolean;
  sendMode?: WaSendMode | null;
  startAt?: string | null;
  quietHours?: QuietHours;
  skipRecentDays?: number | null;
}

/**
 * Whether a campaign can use the template at all. One in review can be chosen:
 * the campaign waits for Meta. A paused one can't be chosen, but one that was
 * paused after it was chosen stays, so its values are not lost.
 */
function isUsable(row: WhatsAppMessageTemplate, isKept: boolean): boolean {
  if (row.category === 'AUTHENTICATION') return false;
  if (effectiveTemplateType(row) === 'CAROUSEL') return false;
  if (sendSupport(row) !== 'ok') return false;
  return (
    isKept ||
    row.status.toUpperCase() === 'APPROVED' ||
    toUiStatus(row.status) === 'in_review'
  );
}

/** The template, when this campaign can use it. */
export async function usableTemplate(
  tx: Tx,
  workspaceId: string,
  campaignId: string,
  wabaId: string,
  templateId: string,
): Promise<WhatsAppMessageTemplate> {
  const template = await findTemplateById(
    { workspaceId, wabaId, id: templateId },
    tx,
  );
  if (!template) throw templateError('TEMPLATE_NOT_FOUND');
  const isKept = (await loadMessages(tx, campaignId)).some(
    (m) => m.message.templateId === template.id,
  );
  if (!isUsable(template, isKept)) throw campaignError('TEMPLATE_NOT_USABLE');
  return template;
}

@Injectable()
export class WhatsAppCampaignsService {
  private readonly logger = new Logger(WhatsAppCampaignsService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly channels: ChannelService,
    private readonly wabas: WabaResolver,
    private readonly templates: TemplateReadService,
  ) {}

  create(
    workspaceId: string,
    userId: string,
    i: { name: string; channelId?: number },
  ): Promise<WhatsAppCampaignDto> {
    return this.guarded('create', workspaceId, async () => {
      const number = await this.pickNumber(workspaceId, i.channelId);
      const timezone = await loadWorkspaceTimezone(this.db, workspaceId);
      const id = await this.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(campaigns)
          .values({
            workspaceId,
            createdById: userId,
            name: i.name,
            type: 'whatsapp',
            status: 'draft',
            schedule: { type: 'whatsapp', timezone },
            contentSource: 'manual',
            channelIds: [String(number.channelId)],
            platforms: ['whatsapp'],
          })
          .returning({ id: campaigns.id });
        await tx
          .insert(whatsappCampaigns)
          .values({ campaignId: row.id, ...number });
        await tx
          .insert(whatsappCampaignMessages)
          .values({ campaignId: row.id, position: 1 });
        return row.id;
      });
      return this.get(workspaceId, id);
    });
  }

  get(workspaceId: string, id: string): Promise<WhatsAppCampaignDto> {
    return this.guarded('get', workspaceId, async () => {
      const { campaign, wa } = await loadCampaign(this.db, workspaceId, id);
      const messages = await loadMessages(this.db, id);
      const templates = messages.flatMap((m) =>
        m.template ? [m.template] : [],
      );
      const [ctx, timezone, approval, channels] = await Promise.all([
        this.templates.presentCtx(workspaceId, templates, { canManage: false }),
        loadWorkspaceTimezone(this.db, workspaceId),
        loadApproval(this.db, id),
        this.channels.getWorkspaceChannels(workspaceId, {
          platform: 'whatsapp',
        }),
      ]);
      return {
        id: campaign.id,
        name: campaign.name,
        status: campaign.status,
        createdById: campaign.createdById,
        createdAt: campaign.createdAt.toISOString(),
        updatedAt: campaign.updatedAt.toISOString(),
        wabaId: wa.wabaId,
        number: toNumber(channels.find((c) => Number(c.id) === wa.channelId)),
        timezone,
        sendMode: wa.sendMode,
        startAt: wa.startAt?.toISOString() ?? null,
        quietHours: wa.quietHours,
        skipRecentDays: wa.skipRecentDays,
        approval,
        plannedPeople: wa.plannedPeople,
        startedAt: wa.lockedAt?.toISOString() ?? null,
        isLeavingOutLate: wa.leaveOutLate,
        isFirst: wa.goFirstAt !== null,
        messages: messages.map((m) => toMessage(m.message, m.template, ctx)),
      };
    });
  }

  update(
    workspaceId: string,
    id: string,
    p: CampaignPatch,
    by?: Editor,
  ): Promise<WhatsAppCampaignDto> {
    return this.guarded('update', workspaceId, async () => {
      const number =
        p.channelId === undefined
          ? null
          : await this.pickNumber(workspaceId, p.channelId);

      await this.db.transaction(async (tx) => {
        const { campaign, wa } = await lockEditable(tx, workspaceId, id, by);
        // "Now" has no time of its own.
        const startAt =
          p.sendMode === 'now'
            ? null
            : p.startAt === undefined || p.startAt === null
              ? p.startAt
              : new Date(p.startAt);
        if (
          campaign.status !== 'draft' &&
          (p.sendMode === null || startAt === null)
        ) {
          throw campaignError('CHOOSE_TIME');
        }
        if (campaign.status !== 'draft' && startAt && startAt <= new Date()) {
          throw campaignError('START_PASSED');
        }
        if (number && number.wabaId !== wa.wabaId) {
          // Templates belong to an account: the chosen one can't go with it.
          const chosen = (await loadMessages(tx, id)).some((m) => m.template);
          if (chosen && !p.clearMessage) throw campaignError('OTHER_ACCOUNT');
          await tx
            .update(whatsappCampaignMessages)
            .set({
              templateId: null,
              rules: EMPTY_RULES,
              updatedAt: new Date(),
            })
            .where(eq(whatsappCampaignMessages.campaignId, id));
        }
        await tx
          .update(whatsappCampaigns)
          .set({
            ...number,
            sendMode: p.sendMode,
            startAt,
            quietHours: p.quietHours,
            skipRecentDays: p.skipRecentDays,
            updatedAt: new Date(),
          })
          .where(eq(whatsappCampaigns.campaignId, id));
        await tx
          .update(campaigns)
          .set({
            name: p.name,
            channelIds: number ? [String(number.channelId)] : undefined,
            updatedAt: new Date(),
          })
          .where(eq(campaigns.id, id));
      });
      return this.get(workspaceId, id);
    });
  }

  /** Saves the message: the template, and how each of its blanks is filled. */
  setMessage(
    workspaceId: string,
    id: string,
    i: { templateId: string | null; rules: MessageRules },
    by?: Editor,
  ): Promise<WhatsAppCampaignDto> {
    return this.guarded('setMessage', workspaceId, async () => {
      await this.db.transaction(async (tx) => {
        const { wa } = await lockEditable(tx, workspaceId, id, by);
        const first = and(
          eq(whatsappCampaignMessages.campaignId, id),
          eq(whatsappCampaignMessages.position, 1),
        );
        if (i.templateId !== null) {
          await usableTemplate(tx, workspaceId, id, wa.wabaId, i.templateId);
        }
        await tx
          .update(whatsappCampaignMessages)
          .set({
            templateId: i.templateId,
            rules: i.templateId === null ? EMPTY_RULES : i.rules,
            updatedAt: new Date(),
          })
          .where(first);
        await touch(tx, id);
      });
      return this.get(workspaceId, id);
    });
  }

  /** A new draft with the same message and lists. When it goes is asked again. */
  duplicate(
    workspaceId: string,
    userId: string,
    id: string,
  ): Promise<WhatsAppCampaignDto> {
    return this.guarded('duplicate', workspaceId, async () => {
      const { campaign, wa } = await loadCampaign(this.db, workspaceId, id);
      const copyId = await this.db.transaction(async (tx) => {
        const suffix = ' (copy)';
        const [row] = await tx
          .insert(campaigns)
          .values({
            workspaceId,
            createdById: userId,
            name: campaign.name.slice(0, NAME_MAX - suffix.length) + suffix,
            description: campaign.description,
            type: 'whatsapp',
            status: 'draft',
            schedule: campaign.schedule,
            contentSource: 'manual',
            channelIds: campaign.channelIds,
            platforms: campaign.platforms,
          })
          .returning({ id: campaigns.id });
        await tx.insert(whatsappCampaigns).values({
          campaignId: row.id,
          channelId: wa.channelId,
          wabaId: wa.wabaId,
          quietHours: wa.quietHours,
          skipRecentDays: wa.skipRecentDays,
        });
        await tx.execute(sql`
        INSERT INTO whatsapp_campaign_messages (campaign_id, position, template_id, rules)
        SELECT ${row.id}::uuid, position, template_id, rules
          FROM whatsapp_campaign_messages WHERE campaign_id = ${id}::uuid`);
        await tx.execute(sql`
        INSERT INTO whatsapp_campaign_sources
          (campaign_id, mode, kind, tag, contact_id, import_id,
           source_campaign_id, source_group, created_at)
        SELECT ${row.id}::uuid, mode, kind, tag, contact_id, import_id,
               source_campaign_id, source_group, created_at
          FROM whatsapp_campaign_sources WHERE campaign_id = ${id}::uuid`);
        return row.id;
      });
      return this.get(workspaceId, copyId);
    });
  }

  remove(workspaceId: string, id: string): Promise<void> {
    return this.guarded('remove', workspaceId, async () => {
      await this.db.transaction(async (tx) => {
        await lockDraft(tx, workspaceId, id);
        await tx.delete(campaigns).where(eq(campaigns.id, id));
      });
    });
  }

  /** A name is a query parameter, and a database error's text carries those. */
  private guarded<T>(
    what: string,
    workspaceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return guardedDb(this.logger, `waCampaign.${what}`, workspaceId, fn);
  }

  /** The chosen number, or the only one there is. */
  private async pickNumber(
    workspaceId: string,
    channelId: number | undefined,
  ): Promise<SendingNumber> {
    const numbers = (await this.wabas.listWabas(workspaceId)).flatMap((g) =>
      g.channels.map((c) => ({ channelId: Number(c.id), wabaId: g.wabaId })),
    );
    if (numbers.length === 0) throw campaignError('NO_NUMBER');
    if (channelId === undefined) {
      if (numbers.length > 1) throw campaignError('CHOOSE_NUMBER');
      return numbers[0];
    }
    const found = numbers.find((n) => n.channelId === channelId);
    if (!found) throw campaignError('NUMBER_NOT_FOUND');
    return found;
  }
}

function toNumber(
  channel: ChannelResponseDto | undefined,
): WhatsAppCampaignDto['number'] {
  if (!channel) return null;
  const phone: unknown = channel.metadata?.displayPhoneNumber;
  return {
    channelId: Number(channel.id),
    name: channel.nickname ?? channel.accountName,
    phone: typeof phone === 'string' && phone ? phone : null,
  };
}

function toTemplate(
  row: WhatsAppMessageTemplate,
  ctx: PresentCtx,
): CampaignTemplateDto {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { canEdit, canDelete, ...language } = toTemplateLanguage(row, ctx);
  return {
    ...language,
    name: row.name,
    type: effectiveTemplateType(row),
    spec: row.spec ?? null,
    preview: previewOf(row, ctx.places),
  };
}

function toMessage(
  message: WhatsAppCampaignMessage,
  template: WhatsAppMessageTemplate | null,
  ctx: PresentCtx,
): CampaignMessageDto {
  return {
    id: message.id,
    position: message.position,
    template: template ? toTemplate(template, ctx) : null,
    rules: message.rules,
    issues: template ? messageIssues(template, message.rules) : [],
  };
}
