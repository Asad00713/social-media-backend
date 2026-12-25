// How a campaign is going, and how it went.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, isNotNull, sql } from 'drizzle-orm';
import { ChannelService } from '../channels/services/channel.service';
import { WhatsAppService } from '../channels/services/whatsapp.service';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import {
  whatsappCampaignRuns,
  type WhatsAppCampaign,
} from '../drizzle/schema/whatsapp-campaigns.schema';
import { errName, guardedDb } from '../inbox/contacts/contact-errors';
import { ContactsService } from '../inbox/contacts/contacts.service';
import { toCsv } from '../inbox/contacts/lib/contacts-csv';
import {
  loadWorkspaceTimezone,
  localDateOf,
} from '../planner/lib/workspace-time';
import { countUsed } from './audience.queries';
import { campaignError } from './campaign-errors';
import { loadCampaign, loadMessages } from './campaign.repository';
import {
  loadComing,
  loadFollowUpPeople,
  type ComingFollowUps,
} from './follow-up.queries';
import { openStart } from './lib/day-plan';
import { costOf } from './lib/rate-card';
import { costPer, notDelivered } from './lib/report';
import {
  clickedTemplates,
  contactsOfTab,
  firstReplyCloses,
  limitFreeAt,
  loadBilled,
  loadCountsByMessage,
  loadDays,
  loadEvents,
  loadFailed,
  loadReadHours,
  loadResults,
  loadScopeCounts,
  loadSpans,
  type BilledMessage,
  type CampaignEventDto,
  type Counts,
  type ResultPerson,
  type ResultTab,
} from './report.queries';
import { forecastDays } from './report-forecast';
import { loadPauseFacts, shareDays } from './report-facts.queries';
import { perDayOf } from './run.queries';
import { timesToCome } from './times.queries';
import type {
  CampaignReportDto,
  CampaignResultsDto,
} from './types/campaign-api.types';

const CLICKS_TTL = '30 minutes';
/** Meta answers for the last 90 days. */
const CLICKS_KEPT_MS = 89 * 86_400_000;
const CSV_MAX = 10_000;

const NO_COMING = new Map<number, ComingFollowUps>();

const NOBODY: Counts = {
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
  peopleReached: 0,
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
  replied: 'Had already replied',
  next_time: 'The next message came first',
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

  /** `runId`: one time of a repeating campaign. */
  report(
    workspaceId: string,
    id: string,
    runId?: string,
    now: Date = new Date(),
  ): Promise<CampaignReportDto> {
    return this.guarded('report', workspaceId, async () => {
      const row = await loadCampaign(this.db, workspaceId, id);
      const { campaign, wa } = row;
      const timeZone = await loadWorkspaceTimezone(this.db, workspaceId);
      const time = runId ? await this.timeOf(id, runId) : null;
      const scope = { id, runId };
      const isOpen =
        campaign.status === 'active' || campaign.status === 'paused';
      const [
        counts,
        messages,
        byMessage,
        spans,
        closesAt,
        sentDays,
        hours,
        failed,
        billed,
        events,
        coming,
        groups,
        [next],
      ] = await Promise.all([
        loadScopeCounts(this.db, scope).then((c) => c ?? NOBODY),
        loadMessages(this.db, id),
        loadCountsByMessage(this.db, scope),
        loadSpans(this.db, scope),
        firstReplyCloses(this.db, scope),
        loadDays(this.db, scope, timeZone),
        loadReadHours(this.db, scope, timeZone),
        loadFailed(this.db, scope, now),
        loadBilled(this.db, scope, timeZone),
        loadEvents(this.db, id),
        isOpen ? loadComing(this.db, id, now, timeZone) : NO_COMING,
        loadFollowUpPeople(this.db, id, now),
        timesToCome(this.db, row, timeZone, now),
      ]);
      void this.refreshClicks(workspaceId, id, wa);

      const { repliesWaiting, peopleReached, ...people } = counts;
      const today = localDateOf(now, timeZone);
      const isSeries = messages.length > 1;
      const days =
        isSeries && isOpen && wa.lockedAt !== null
          ? await forecastDays(this.db, {
              row,
              messages,
              counts: byMessage,
              coming,
              days: sentDays,
              timeZone,
              now,
            })
          : sentDays;
      const pauseReason = campaign.status === 'paused' ? wa.pauseReason : null;
      const [shared, pauseFacts, nextAt] = await Promise.all([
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
        campaign.status === 'active'
          ? this.nextAt(wa, people.waiting > 0, coming, timeZone, now)
          : Promise.resolve(null),
      ]);
      const usd = usdOf(billed);
      // Meta counts by template, and every time of a repeat uses the same one.
      const clicks = time ? null : wa.clicks;
      return {
        status: campaign.status,
        startedAt: (time ? time.startedAt : wa.lockedAt)?.toISOString() ?? null,
        stoppedAt:
          campaign.status === 'completed'
            ? (wa.stoppedAt?.toISOString() ?? null)
            : null,
        time: time
          ? {
              id: time.id,
              number: time.number,
              plannedAt: time.plannedAt.toISOString(),
            }
          : null,
        pause:
          pauseReason && pauseFacts
            ? {
                reason: pauseReason,
                messageId: wa.pauseMessageId,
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
        peopleReached,
        messages: messages.map(({ message: m }) => {
          const own = byMessage.get(m.id) ?? NOBODY;
          const cost = usdOf(billed.filter((b) => b.messageId === m.id));
          const clicked = time ? null : isSeries ? m.clicks : wa.clicks;
          return {
            id: m.id,
            position: m.position,
            gapDays: m.gapDays,
            goesTo: m.goesTo,
            sent: own.reached,
            delivered: own.delivered,
            read: own.read,
            replied: own.replied,
            waiting: own.waiting,
            failed: own.failed,
            firstSentAt: spans.get(m.id)?.first ?? null,
            lastSentAt: spans.get(m.id)?.last ?? null,
            nextAt: coming.get(m.position)?.firstAt?.toISOString() ?? null,
            clicks: clicked,
            cost: {
              usd: cost,
              perReply: costPer(cost, own.replied),
              perClick: costPer(cost, clicked),
            },
            group: groups.get(m.id) ?? null,
          };
        }),
        replies: { waiting: repliesWaiting, firstClosesAt: closesAt },
        days: shared.days,
        sharing: shared.sharing,
        today,
        nextAt:
          nextAt ??
          (people.waiting === 0 && isOpenRepeat(campaign.status) && !time
            ? (next?.plannedAt.toISOString() ?? null)
            : null),
        notDelivered: notDelivered(failed, now),
        readByHour: hours,
        clicks,
        cost: {
          usd,
          perReply: costPer(usd, people.replied),
          perClick: costPer(usd, clicks),
        },
        events: time ? eventsOf(events, time) : events,
      };
    });
  }

  private async timeOf(id: string, runId: string) {
    const runs = await this.db
      .select()
      .from(whatsappCampaignRuns)
      .where(
        and(
          eq(whatsappCampaignRuns.campaignId, id),
          isNotNull(whatsappCampaignRuns.startedAt),
        ),
      )
      .orderBy(asc(whatsappCampaignRuns.startedAt));
    const at = runs.findIndex((r) => r.id === runId);
    if (at < 0) throw campaignError('TIME_NOT_FOUND');
    return { ...runs[at], endedAt: runs[at + 1]?.startedAt ?? null };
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
      messageId?: string;
      runId?: string;
    },
  ): Promise<CampaignResultsDto> {
    return this.guarded('results', workspaceId, async () => {
      await loadCampaign(this.db, workspaceId, id);
      const asOf = q.asOf ? new Date(q.asOf) : new Date();
      const { messageId, runId } = q;
      const scope = { id, messageId, runId };
      const page = await loadResults(this.db, scope, { ...q, asOf });
      return { ...page, asOf: asOf.toISOString() };
    });
  }

  resultsCsv(
    workspaceId: string,
    id: string,
    q: { tab: ResultTab; q?: string; messageId?: string; runId?: string },
  ): Promise<{ fileName: string; body: string }> {
    return this.guarded('resultsCsv', workspaceId, async () => {
      await loadCampaign(this.db, workspaceId, id);
      const { tab, messageId, runId } = q;
      const scope = { id, messageId, runId };
      const isSeries = (await loadMessages(this.db, id)).length > 1;
      const { items } = await loadResults(this.db, scope, {
        tab,
        q: q.q,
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
            ...(isSeries ? ['Message'] : []),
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
            ...(isSeries ? [String(p.position)] : []),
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
    i: { tab: ResultTab; tag: string; messageId?: string; runId?: string },
  ): Promise<{ updated: number; skipped: number }> {
    return this.guarded('tag', workspaceId, async () => {
      await loadCampaign(this.db, workspaceId, id);
      const { messageId, runId } = i;
      const scope = { id, messageId, runId };
      const ids = await contactsOfTab(this.db, scope, i.tab);
      if (ids.length === 0) throw campaignError('CHOOSE_CONTACTS');
      return this.contacts.bulkTags(workspaceId, ids, i.tag, 'add');
    });
  }

  /** When the next messages go; null while they are going, or none are left. */
  private async nextAt(
    wa: WhatsAppCampaign,
    isWaiting: boolean,
    coming: Map<number, ComingFollowUps>,
    timeZone: string,
    now: Date,
  ): Promise<string | null> {
    const turns = [...coming.values()].flatMap((c) => c.firstAt ?? []);
    if (!isWaiting && turns.length === 0) return null;
    const perDay = await perDayOf(this.db, wa.wabaId);
    const isFull =
      perDay !== null && (await countUsed(this.db, wa.wabaId, now)) >= perDay;
    const free = isFull ? await limitFreeAt(this.db, wa.wabaId, now) : null;
    const turn = isWaiting
      ? now
      : new Date(Math.min(...turns.map((t) => t.getTime())));
    const at = new Date(Math.max((free ?? now).getTime(), turn.getTime()));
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
    const { channelId } = wa;
    if (wa.lockedAt === null || channelId === null) return;
    try {
      // One reader at a time, on any server.
      const mine = await this.db.execute(sql`
        UPDATE whatsapp_campaigns SET clicks_at = now()
         WHERE campaign_id = ${id}::uuid
           AND (clicks_at IS NULL OR clicks_at < now() - ${CLICKS_TTL}::interval)`);
      if ((mine.rowCount ?? 0) === 0) return;
      const templates = await clickedTemplates(this.db, id);
      const now = new Date();
      if (!templates.some((t) => t.to >= now)) return;
      const token = await this.channels.getAccessToken(channelId, workspaceId);
      const oldest = new Date(now.getTime() - CLICKS_KEPT_MS);
      const read = await Promise.all(
        templates.map(async (t) => {
          // A part of the days would look like all of them.
          const isKnowable = !t.isShared && t.from >= oldest;
          const clicks = isKnowable
            ? await this.whatsapp.getTemplateClicks(token, wa.wabaId, {
                metaTemplateId: t.metaTemplateId,
                from: t.from,
                to: now,
              })
            : null;
          return { ...t, clicks, isKnowable };
        }),
      );
      if (read.every((t) => t.isKnowable && t.clicks === null)) return;
      // Another campaign uses the message now: what was read before still holds.
      if (read.some((t) => t.isShared)) return;
      const isWhole = read.every((t) => t.isKnowable);
      const total = read.reduce((sum, t) => sum + (t.clicks ?? 0), 0);
      await this.db.execute(sql`
        UPDATE whatsapp_campaigns SET clicks = ${isWhole ? total : null}::int
         WHERE campaign_id = ${id}::uuid`);
      const ids = [...new Set(read.flatMap((t) => t.messageIds))];
      for (const messageId of ids) {
        const own = read.filter((t) => t.messageIds.includes(messageId));
        const isOwn = own.every(
          (t) => t.isKnowable && t.messageIds.length === 1,
        );
        const known = own.flatMap((t) => t.clicks ?? []);
        const clicks =
          isOwn && known.length > 0 ? known.reduce((a, b) => a + b, 0) : null;
        await this.db.execute(sql`
          UPDATE whatsapp_campaign_messages SET clicks = ${clicks}::int
           WHERE id = ${messageId}::uuid`);
      }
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

const isOpenRepeat = (status: string) =>
  status === 'active' || status === 'scheduled';

/** Each kind and day on the price card of that day. */
function usdOf(billed: BilledMessage[]): number {
  const groups = new Map<string, BilledMessage[]>();
  for (const b of billed) {
    const key = `${b.category}|${b.day}`;
    const group = groups.get(key);
    if (group) group.push(b);
    else groups.set(key, [b]);
  }
  const usd = [...groups.values()].reduce(
    (sum, g) =>
      sum +
      costOf(
        g.map((b) => b.phone),
        g[0].category,
        g[0].day,
      ).usd,
    0,
  );
  return Math.round(usd * 10_000) / 10_000;
}

/** What happened from this time's start to the start of the next one. */
const eventsOf = (
  events: CampaignEventDto[],
  time: { startedAt: Date | null; endedAt: Date | null },
): CampaignEventDto[] => {
  // The start itself is written a moment after its own clock.
  const from = (time.startedAt?.getTime() ?? 0) - 1000;
  const to = time.endedAt ? time.endedAt.getTime() - 1000 : Infinity;
  return events.filter((e) => {
    const at = Date.parse(e.at);
    return at >= from && at < to;
  });
};
