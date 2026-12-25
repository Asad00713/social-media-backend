// The last look before sending: what is missing, whether Meta can bill the
// account, who can approve, and a test message.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import { contacts } from '../drizzle/schema/contacts.schema';
import { guardedDb } from '../inbox/contacts/contact-errors';
import { RecipientsService } from '../notifications/recipients.service';
import {
  loadWorkspaceTimezone,
  zonedClock,
} from '../planner/lib/workspace-time';
import { TemplateTestSendService } from '../whatsapp-templates/services/template-test-send.service';
import { CampaignAccountService } from './campaign-account.service';
import { CampaignAudienceService } from './campaign-audience.service';
import { campaignError } from './campaign-errors';
import { hhmm, isQuiet } from './lib/day-plan';
import { whenOf } from './campaign.repository';
import { readyProblems, templateStateOf } from './lib/readiness';
import {
  messageIssues,
  resolveValues,
  type MessagePerson,
} from './lib/value-rules';
import { messagesOfTime, openMessages } from './ready-messages';
import { timesToCome } from './times.queries';
import type { CampaignReadyDto } from './types/campaign-api.types';

@Injectable()
export class CampaignReadyService {
  private readonly logger = new Logger(CampaignReadyService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly audience: CampaignAudienceService,
    private readonly accounts: CampaignAccountService,
    private readonly recipients: RecipientsService,
    private readonly tests: TemplateTestSendService,
  ) {}

  /** The people, quality, limit and days are in the summary. */
  ready(
    workspaceId: string,
    id: string,
    now: Date = new Date(),
  ): Promise<CampaignReadyDto> {
    return this.guarded('ready', workspaceId, async () => {
      const [loaded, timeZone, admins] = await Promise.all([
        this.audience.load(this.db, workspaceId, id),
        loadWorkspaceTimezone(this.db, workspaceId),
        this.recipients.admins(workspaceId),
      ]);
      const { campaign, wa, template, messages, audience } = loaded;
      const [next = null] = await timesToCome(this.db, loaded, timeZone, now);
      const people = audience.getting.length;
      return {
        problems: readyProblems(
          {
            channelId: wa.channelId,
            messages:
              wa.lockedAt === null
                ? messagesOfTime(messages, next, now)
                : await openMessages(this.db, loaded, next, now),
            people,
            timeZone,
            // Once launched its time was fine: it may be past while Meta still
            // reads the message, and it goes out by itself after that.
            when:
              campaign.status === 'draft'
                ? whenOf(wa, now, timeZone)
                : undefined,
          },
          now,
        ),
        people,
        // A follow-up in review only holds itself up.
        isInReview: templateStateOf(template) === 'review',
        isQuietNow: isQuiet(hhmm(zonedClock(now, timeZone)), wa.quietHours),
        payment: await this.payment(workspaceId, wa.channelId, wa.wabaId),
        approvers: admins.map(({ id, name }) => ({ id, name })),
      };
    });
  }

  /** The message as one person would get it, sent to a phone the user types. */
  test(
    workspaceId: string,
    userId: string,
    id: string,
    i: { to: string; contactId?: string; messageId?: string },
  ): Promise<{ messageId: string }> {
    return this.guarded('test', workspaceId, async () => {
      const { wa, messages, audience } = await this.audience.load(
        this.db,
        workspaceId,
        id,
      );
      const chosen = i.messageId
        ? messages.find((m) => m.message.id === i.messageId)
        : messages[0];
      if (!chosen) throw campaignError('MESSAGE_NOT_FOUND');
      const { template } = chosen;
      const { rules } = chosen.message;
      if (wa.channelId === null) throw campaignError('NUMBER_NOT_FOUND');
      if (!template) {
        throw campaignError('NOT_READY', { problems: ['message'] });
      }
      if (messageIssues(template, rules).length > 0) {
        throw campaignError('NOT_READY', { problems: ['blanks'] });
      }
      const first = audience.getting[0];
      const as: MessagePerson = i.contactId
        ? await this.contact(workspaceId, i.contactId)
        : {
            name: first?.name ?? null,
            email: first?.email ?? null,
            phone: first?.phone ?? i.to,
          };
      return this.tests.send(workspaceId, userId, template.id, {
        channelId: wa.channelId,
        to: i.to,
        values: resolveValues(rules, as, template.language),
      });
    });
  }

  private async contact(
    workspaceId: string,
    contactId: string,
  ): Promise<MessagePerson> {
    const [row] = await this.db
      .select({
        name: contacts.name,
        email: contacts.email,
        phone: contacts.phoneE164,
      })
      .from(contacts)
      .where(
        and(eq(contacts.id, contactId), eq(contacts.workspaceId, workspaceId)),
      );
    if (!row) throw campaignError('CHOOSE_CONTACTS');
    return { ...row, phone: row.phone ?? '' };
  }

  /** `unknown` is honest: Meta doesn't tell every app. Never shown as ready. */
  private async payment(
    workspaceId: string,
    channelId: number | null,
    wabaId: string,
  ): Promise<CampaignReadyDto['payment']> {
    const refused = await this.db.execute(sql`
      SELECT 1 FROM whatsapp_campaigns w
        JOIN campaigns c ON c.id = w.campaign_id AND c.status = 'paused'
       WHERE w.waba_id = ${wabaId} AND w.pause_reason = 'payment' LIMIT 1`);
    if (refused.rows.length > 0) return 'refused';
    if (channelId === null) return 'unknown';
    const { hasFunding } = await this.accounts.owner({
      workspaceId,
      channelId,
      wabaId,
    });
    return hasFunding ? 'ready' : 'unknown';
  }

  private guarded<T>(
    what: string,
    workspaceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return guardedDb(this.logger, `waCampaign.${what}`, workspaceId, fn);
  }
}
