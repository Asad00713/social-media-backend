// How a campaign is going, and how it went.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { ChannelService } from '../channels/services/channel.service';
import { WhatsAppService } from '../channels/services/whatsapp.service';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import type { WhatsAppCampaign } from '../drizzle/schema/whatsapp-campaigns.schema';
import { errName, guardedDb } from '../inbox/contacts/contact-errors';
import { ContactsService } from '../inbox/contacts/contacts.service';
import { toCsv } from '../inbox/contacts/lib/contacts-csv';
import {
  loadWorkspaceTimezone,
  localDateOf,
} from '../planner/lib/workspace-time';
import { countUsed } from './audience.queries';
import { campaignError } from './campaign-errors';
import { loadCampaign } from './campaign.repository';
import { openStart } from './lib/day-plan';
import { costOf } from './lib/rate-card';
import { costPer, notDelivered } from './lib/report';
import {
  clicksRange,
  contactsOfTab,
  firstReplyCloses,
  limitFreeAt,
  loadBilled,
  loadCounts,
  loadDays,
  loadEvents,
  loadFailed,
  loadReadHours,
  loadResults,
  type PeopleCounts,
  type ResultPerson,
  type ResultTab,
} from './report.queries';
import { loadPauseFacts, shareDays } from './report-facts.queries';
import { perDayOf } from './run.queries';
import type {
  CampaignReportDto,
  CampaignResultsDto,
} from './types/campaign-api.types';

const CLICKS_TTL = '30 minutes';
const CSV_MAX = 10_000;

const NOBODY: PeopleCounts & { repliesWaiting: number } = {
  total: 0,
  waiting: 0,
  held: 0,
  reached: 0,
  delivered: 0,
  read: 0,
  replied: 0,
  failed: 0,
  skipped: 0,
  stoppedOffers: 0,
  repliesWaiting: 0,
};

const REASON_WORDS: Record<string, string> = {
  not_on_whatsapp: 'Not on WhatsApp',
  meta_limit: 'Got too many offers from businesses lately',
  opted_out: 'Turned offers off in WhatsApp',
  experiment: 'In a test group of Meta',
  country: 'Meta doesn’t deliver to their country',
  values: 'A value didn’t fit the message',
  temporary: 'WhatsApp was not reachable',
  no_answer: 'No answer from WhatsApp',
  removed: 'Removed from Contacts',
  stopped: 'Stopped offers from you',
  no_opt_in: 'No opt-in on this number',
  campaign_stopped: 'The campaign was stopped',
  recent: 'Got another campaign just before',
  number_changed: 'Their number was changed',
  us_number: 'United States number',
  offer_ended: 'The offer had ended',
};

const STATE_WORDS: Record<ResultPerson['state'], string> = {
  waiting: 'Waiting',
  claimed: 'Sending',
  checking: 'Sending',
  held: 'Held by Meta',
  sent: 'Sent',
  delivered: 'Delivered',
  read: 'Read',
  failed: 'Not delivered',
  skipped: 'Left out',
};

@Injectable()
export class CampaignReportService {
  private readonly logger = new Logger(CampaignReportService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly channels: ChannelService,
    private readonly whatsapp: WhatsAppService,
    private readonly contacts: ContactsService,
  ) {}

  report(
    workspaceId: string,
    id: string,
    now: Date = new Date(),
  ): Promise<CampaignReportDto> {
    return this.guarded('report', workspaceId, async () => {
      const { campaign, wa } = await loadCampaign(this.db, workspaceId, id);
      const timeZone = await loadWorkspaceTimezone(this.db, workspaceId);
      const [counts, closesAt, days, hours, failed, billed, events, nextAt] =
        await Promise.all([
          loadCounts(this.db, [id]).then((m) => m.get(id) ?? NOBODY),
          firstReplyCloses(this.db, id),
          loadDays(this.db, id, timeZone),
          loadReadHours(this.db, id, timeZone),
          loadFailed(this.db, id, now),
          loadBilled(this.db, id),
          loadEvents(this.db, id),
          campaign.status === 'active'
            ? this.nextAt(wa, timeZone, now)
            : Promise.resolve(null),
        ]);
      void this.refreshClicks(workspaceId, id, wa);

      const { repliesWaiting, ...people } = counts;
      const today = localDateOf(now, timeZone);
      const pauseReason = campaign.status === 'paused' ? wa.pauseReason : null;
      const [shared, pauseFacts] = await Promise.all([
        shareDays(this.db, {
          workspaceId,
          wabaId: wa.wabaId,
          campaignId: id,
          timeZone,
          days,
          today,
          now,
        }),
        pauseReason ? loadPauseFacts(this.db, id) : Promise.resolve(null),
      ]);
      const on = localDateOf(wa.lockedAt ?? now, timeZone);
      const usd = (['MARKETING', 'UTILITY'] as const).reduce(
        (sum, category) =>
          sum +
          costOf(
            billed.flatMap((b) => (b.category === category ? [b.phone] : [])),
            category,
            on,
          ).usd,
        0,
      );
      return {
        status: campaign.status,
        startedAt: wa.lockedAt?.toISOString() ?? null,
        stoppedAt: wa.stoppedAt?.toISOString() ?? null,
        pause:
          pauseReason && pauseFacts
            ? {
                reason: pauseReason,
                at: wa.pausedAt?.toISOString() ?? null,
                until: wa.pauseUntil?.toISOString() ?? pauseFacts.until,
                code: wa.pauseCode,
                allowedAgainAt: wa.allowedAgainAt?.toISOString() ?? null,
                nth: pauseFacts.nth,
                firstStopAt: pauseFacts.firstStopAt,
                earlierMessage: pauseFacts.earlierMessage,
              }
            : null,
        people,
        replies: { waiting: repliesWaiting, firstClosesAt: closesAt },
        days: shared.days,
        sharing: shared.sharing,
        today,
        nextAt: people.waiting > 0 ? nextAt : null,
        notDelivered: notDelivered(failed, now),
        readByHour: hours,
        clicks: wa.clicks,
        cost: {
          usd,
          perReply: costPer(usd, people.replied),
          perClick: costPer(usd, wa.clicks),
        },
        events,
      };
    });
  }

  results(
    workspaceId: string,
    id: string,
    q: {
      tab: ResultTab;
      q?: string;
      offset: number;
      limit: number;
      asOf?: string;
    },
  ): Promise<CampaignResultsDto> {
    return this.guarded('results', workspaceId, async () => {
      await loadCampaign(this.db, workspaceId, id);
      const asOf = q.asOf ? new Date(q.asOf) : new Date();
      const page = await loadResults(this.db, id, { ...q, asOf });
      return { ...page, asOf: asOf.toISOString() };
    });
  }

  resultsCsv(
    workspaceId: string,
    id: string,
    tab: ResultTab,
    q?: string,
  ): Promise<{ fileName: string; body: string }> {
    return this.guarded('resultsCsv', workspaceId, async () => {
      await loadCampaign(this.db, workspaceId, id);
      const { items } = await loadResults(this.db, id, {
        tab,
        q,
        offset: 0,
        limit: CSV_MAX,
        asOf: new Date(),
      });
      return {
        fileName: `campaign-results-${new Date().toISOString().slice(0, 10)}.csv`,
        body: toCsv(
          [
            'Name',
            'Phone',
            'Status',
            'Reason',
            'Sent',
            'Delivered',
            'Read',
            'Replied',
            'Reply',
            'Stopped offers',
          ],
          items.map((p) => [
            p.name,
            p.phone,
            STATE_WORDS[p.state],
            p.reason ? (REASON_WORDS[p.reason] ?? 'Other') : null,
            p.sentAt,
            p.deliveredAt,
            p.readAt,
            p.repliedAt,
            p.reply,
            p.stoppedAt,
          ]),
        ),
      };
    });
  }

  /** Puts a tag on the contacts of one group, to choose them again later. */
  tag(
    workspaceId: string,
    id: string,
    i: { tab: ResultTab; tag: string },
  ): Promise<{ updated: number; skipped: number }> {
    return this.guarded('tag', workspaceId, async () => {
      await loadCampaign(this.db, workspaceId, id);
      const ids = await contactsOfTab(this.db, id, i.tab);
      if (ids.length === 0) throw campaignError('CHOOSE_CONTACTS');
      return this.contacts.bulkTags(workspaceId, ids, i.tag, 'add');
    });
  }

  /** When the next messages go; null while they are going. */
  private async nextAt(
    wa: WhatsAppCampaign,
    timeZone: string,
    now: Date,
  ): Promise<string | null> {
    const perDay = await perDayOf(this.db, wa.wabaId);
    const isFull =
      perDay !== null && (await countUsed(this.db, wa.wabaId, now)) >= perDay;
    const free = isFull ? await limitFreeAt(this.db, wa.wabaId, now) : null;
    const at = free ?? now;
    const isQuietOff = wa.quietOffUntil !== null && wa.quietOffUntil > at;
    const next = isQuietOff ? at : openStart(at, timeZone, wa.quietHours);
    return next > now ? next.toISOString() : null;
  }

  /**
   * Meta has clicks for a week after a message and counts them by template,
   * so they are read while a campaign is young and only when they are its own.
   * The report shows the last ones read. Never throws.
   */
  async refreshClicks(
    workspaceId: string,
    id: string,
    wa: WhatsAppCampaign,
  ): Promise<void> {
    if (wa.lockedAt === null || wa.channelId === null) return;
    try {
      // One reader at a time, on any server.
      const mine = await this.db.execute(sql`
        UPDATE whatsapp_campaigns SET clicks_at = now()
         WHERE campaign_id = ${id}::uuid
           AND (clicks_at IS NULL OR clicks_at < now() - ${CLICKS_TTL}::interval)`);
      if ((mine.rowCount ?? 0) === 0) return;
      const range = await clicksRange(this.db, id);
      if (!range || range.to < new Date()) return;
      const token = await this.channels.getAccessToken(
        wa.channelId,
        workspaceId,
      );
      const to = new Date();
      const found = await Promise.all(
        range.metaTemplateIds.map((metaTemplateId) =>
          this.whatsapp.getTemplateClicks(token, wa.wabaId, {
            metaTemplateId,
            from: range.from,
            to,
          }),
        ),
      );
      const known = found.filter((n): n is number => n !== null);
      if (known.length === 0) return;
      await this.db.execute(sql`
        UPDATE whatsapp_campaigns SET clicks = ${known.reduce((a, b) => a + b, 0)}::int
         WHERE campaign_id = ${id}::uuid`);
    } catch (err) {
      this.logger.warn(`Clicks of campaign ${id} not read (${errName(err)})`);
    }
  }

  private guarded<T>(
    what: string,
    workspaceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return guardedDb(this.logger, `waCampaign.${what}`, workspaceId, fn);
  }
}
