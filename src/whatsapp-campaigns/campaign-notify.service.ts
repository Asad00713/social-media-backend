// The bell messages of WhatsApp campaigns: who is told what. Never throws: a
// campaign must not stop because a notification failed.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import type { NotificationPriority } from '../drizzle/schema';
import { campaigns } from '../drizzle/schema/campaigns.schema';
import {
  whatsappCampaigns,
  type PauseReason,
} from '../drizzle/schema/whatsapp-campaigns.schema';
import { errName } from '../inbox/contacts/contact-errors';
import { NotificationEmitterService } from '../notifications/notification-emitter.service';
import { RecipientsService } from '../notifications/recipients.service';

const PAUSED_BECAUSE: Record<Exclude<PauseReason, 'user'>, string> = {
  early_stop: 'Several people asked to stop. Continue or stop?',
  not_ready: 'Something is missing. Open it to see what.',
  more_people:
    'It has many more people now than were confirmed. Check it, then continue.',
  offer_ended: 'The offer has ended, and some people are still waiting.',
  template_paused: 'Meta paused its message for a while.',
  template_disabled: 'Meta turned its message off. Choose another one.',
  template_missing: 'Its message is no longer available. Choose another one.',
  payment: 'Meta couldn’t charge your payment method.',
  account_restricted: 'Meta restricted your WhatsApp account.',
  limited: 'Meta is limiting how much this number can send.',
  number: 'Its WhatsApp number needs to be connected again.',
  media: 'WhatsApp couldn’t open its picture or file. Choose another one.',
  refused: 'Meta refused to send it. Open it to see why.',
};

/** The width of the notifications' title column. */
const TITLE_MAX = 255;

export type CampaignNews =
  | { kind: 'asked' | 'reminded'; note: string | null }
  | { kind: 'approved' }
  | { kind: 'sent_back'; note: string }
  | { kind: 'paused'; reason: Exclude<PauseReason, 'user'> }
  | { kind: 'allowed_again' }
  /** A repeat goes tomorrow. */
  | {
      kind: 'next_time';
      at: Date;
      timeZone: string;
      people: number;
      /** The date in it is over by then: unchanged, it can't go. */
      hasOfferEnded: boolean;
    }
  | {
      kind: 'skipped_time';
      reason: 'missed' | 'nobody';
      at: Date;
      timeZone: string;
    }
  | { kind: 'finished'; people: number };

/** "Friday, Jan 16, 10:00 AM" on the workspace's clock. */
const dayAndTime = (at: Date, timeZone: string): string =>
  at.toLocaleString('en-US', {
    timeZone,
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });

function wordsOf(news: CampaignNews): {
  title: string;
  message: string;
  priority: NotificationPriority;
} {
  switch (news.kind) {
    case 'asked':
      return {
        title: 'WhatsApp campaign to approve',
        message: news.note ?? 'Check it, then approve it or send it back.',
        priority: 'high',
      };
    case 'reminded':
      return {
        title: 'Still waiting for your approval',
        message: news.note ?? 'Check it, then approve it or send it back.',
        priority: 'high',
      };
    case 'approved':
      return {
        title: 'Campaign approved',
        message: 'It goes out as planned.',
        priority: 'medium',
      };
    case 'sent_back':
      return {
        title: 'Campaign sent back',
        message: news.note,
        priority: 'high',
      };
    case 'paused':
      return {
        title: 'Campaign paused',
        message: PAUSED_BECAUSE[news.reason],
        priority: 'high',
      };
    case 'allowed_again':
      return {
        title: 'You can continue your campaign',
        message: 'Meta allows its message again.',
        priority: 'high',
      };
    case 'next_time':
      return {
        title: 'Your campaign goes out again soon',
        message: news.hasOfferEnded
          ? `${dayAndTime(news.at, news.timeZone)}. The date in the message is over by then. Change it, or the campaign pauses.`
          : `${dayAndTime(news.at, news.timeZone)}. If you change nothing, the last message goes again.`,
        priority: 'medium',
      };
    case 'skipped_time':
      return {
        title: 'One message didn’t go out',
        message:
          news.reason === 'nobody'
            ? `${dayAndTime(news.at, news.timeZone)}: nobody could get it. The next one goes as planned.`
            : `${dayAndTime(news.at, news.timeZone)} had passed before it could go. The next one goes as planned.`,
        priority: 'high',
      };
    case 'finished':
      return {
        title: 'Campaign finished',
        message: `It reached ${news.people} ${news.people === 1 ? 'person' : 'people'}.`,
        priority: 'low',
      };
  }
}

@Injectable()
export class CampaignNotifyService {
  private readonly logger = new Logger(CampaignNotifyService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly emitter: NotificationEmitterService,
    private readonly recipients: RecipientsService,
  ) {}

  /** Answers with who was told. */
  async tell(campaignId: string, news: CampaignNews): Promise<string[]> {
    const told: string[] = [];
    try {
      const [row] = await this.db
        .select({ campaign: campaigns, wa: whatsappCampaigns })
        .from(campaigns)
        .innerJoin(
          whatsappCampaigns,
          eq(whatsappCampaigns.campaignId, campaigns.id),
        )
        .where(eq(campaigns.id, campaignId));
      if (!row) return told;
      const { workspaceId, name } = row.campaign;
      const { title, message, priority } = wordsOf(news);
      for (const userId of await this.whoFor(news, workspaceId, row.wa)) {
        await this.emitter.whatsappCampaignUpdate(
          userId,
          `${title}: ${name}`.slice(0, TITLE_MAX),
          message,
          {
            priority,
            actionUrl: `/w/${workspaceId}/campaigns/${campaignId}`,
            metadata: {
              workspaceId,
              campaignId,
              kind: news.kind,
              ...(news.kind === 'paused' ? { reason: news.reason } : {}),
            },
          },
        );
        told.push(userId);
      }
    } catch (err) {
      this.logger.warn(
        `Notification "${news.kind}" of campaign ${campaignId} failed (${errName(err)})`,
      );
    }
    return told;
  }

  private async whoFor(
    news: CampaignNews,
    workspaceId: string,
    wa: typeof whatsappCampaigns.$inferSelect,
  ): Promise<string[]> {
    if (news.kind === 'asked' || news.kind === 'reminded') {
      const admins = (await this.recipients.admins(workspaceId)).map(
        (r) => r.id,
      );
      // The one who was chosen may have left since.
      return wa.approverUserId && admins.includes(wa.approverUserId)
        ? [wa.approverUserId]
        : admins.filter((id) => id !== wa.askedByUserId);
    }
    if (news.kind === 'approved' || news.kind === 'sent_back') {
      return this.recipients.stillIn(workspaceId, [wa.askedByUserId]);
    }
    // A Member who asked follows their campaign too.
    const [launcher, asker] = await Promise.all([
      this.recipients.stillIn(workspaceId, [wa.launchedByUserId]),
      this.recipients.stillIn(workspaceId, [wa.askedByUserId]),
    ]);
    // Someone who can act on it always hears.
    const owner = launcher.length
      ? null
      : await this.recipients.owner(workspaceId);
    return [...new Set([...launcher, ...(owner ? [owner.id] : []), ...asker])];
  }
}
