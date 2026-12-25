// Who a WhatsApp campaign goes to: its lists, the reasons people are left out,
// the opt-ins confirmed for it, and what all of that costs.
//
// A phone, name or search term is a query parameter here, and a database
// error's text carries those, so every read and write goes through guardedDb.

import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import { DRIZZLE } from '../drizzle/drizzle.module';
import type {
  AudienceKind,
  AudienceMode,
  EarlierGroup,
} from '../drizzle/schema/whatsapp-campaigns.schema';
import type { WhatsAppMessageTemplate } from '../drizzle/schema/whatsapp-templates.schema';
import { guardedDb } from '../inbox/contacts/contact-errors';
import { toCsv } from '../inbox/contacts/lib/contacts-csv';
import type { MessagingHealthDto } from '../inbox/whatsapp-new-message/new-message.types';
import { WhatsAppNewMessageService } from '../inbox/whatsapp-new-message/whatsapp-new-message.service';
import {
  addDays,
  loadWorkspaceTimezone,
  localDateOf,
} from '../planner/lib/workspace-time';
import {
  countPeople,
  givenSources,
  loadAudience,
  loadEarlier,
  loadLimitUse,
  loadLists,
  loadUsedFiles,
  PICKED,
  type SourceRow,
  type Tx,
} from './audience.queries';
import { campaignError } from './campaign-errors';
import {
  loadCampaign,
  loadMessages,
  lockEditable,
  touch,
  type Editor,
  type LoadedCampaign,
  type LoadedMessage,
} from './campaign.repository';
import {
  isUsNumber,
  sortAudience,
  type AudiencePerson,
  type LeftOutReason,
  type SortedAudience,
} from './lib/audience';
import { openStart, planDays } from './lib/day-plan';
import { costOf } from './lib/rate-card';
import { hasOfferEnded } from './lib/readiness';
import { firstRepeatTime, repeatTimes } from './lib/repeat-times';
import { offerEndOf } from './lib/value-rules';
import { timesToCome, type TimeToCome } from './times.queries';
import type {
  CampaignPeopleDto,
  CampaignSummaryDto,
  EarlierCampaignDto,
  UsedFileDto,
} from './types/campaign-api.types';
import type { MessageRules } from './types/message-rules';

/** A list as a client names it; several contacts can travel together. */
export interface ListChoice {
  mode: AudienceMode;
  kind: AudienceKind;
  tag?: string;
  /** Left out when removing: every hand-picked contact. */
  contactIds?: string[];
  importId?: string;
  campaignId?: string;
  group?: EarlierGroup;
}

export interface PeopleQuery {
  view: 'getting' | 'left_out';
  reason?: LeftOutReason;
  q?: string;
  offset: number;
  limit: number;
}

const REASON_WORDS: Record<LeftOutReason, string> = {
  removed: 'Removed by you',
  tag: 'In a list you left out',
  no_phone: 'No phone number',
  us_number: 'United States number',
  stopped: 'Stopped offers from you',
  recent: 'Messaged recently',
  no_opt_in: 'No opt-in on this number',
};

const toRows = (choices: ListChoice[]): SourceRow[] =>
  choices.flatMap((c) => {
    const row: SourceRow = {
      mode: c.mode,
      kind: c.kind,
      tag: null,
      contact_id: null,
      import_id: null,
      source_campaign_id: null,
      source_group: null,
    };
    switch (c.kind) {
      case 'tag':
        return [{ ...row, tag: c.tag ?? null }];
      case 'contact':
        return (c.contactIds ?? []).map((id) => ({ ...row, contact_id: id }));
      case 'file':
        return [{ ...row, import_id: c.importId ?? null }];
      case 'campaign':
        return [
          {
            ...row,
            source_campaign_id: c.campaignId ?? null,
            source_group: c.group ?? null,
          },
        ];
    }
  });

/** Matches a name, an email, or a phone typed with spaces or a leading 0. */
function matcherOf(q: string | undefined): (p: AudiencePerson) => boolean {
  const term = (q ?? '').trim().toLowerCase();
  if (term === '') return () => true;
  const digits = /[a-z@]/.test(term)
    ? ''
    : term.replace(/\D/g, '').replace(/^0+/, '');
  return (p) =>
    (p.name ?? '').toLowerCase().includes(term) ||
    (p.email ?? '').toLowerCase().includes(term) ||
    (digits !== '' && (p.phone ?? '').includes(digits));
}

/** The people an opt-in would let in, as the consent table names them. */
const noOptInKeys = (audience: SortedAudience): string[] =>
  audience.leftOut
    .flatMap(({ person, reason }) =>
      reason === 'no_opt_in' && person.phone ? [person.phone.slice(1)] : [],
    )
    .sort();

/** Changes with any person or the number, not only with how many they are. */
const optInTokenOf = (
  channelId: number | null,
  keys: string[],
): string | null =>
  channelId === null || keys.length === 0
    ? null
    : createHash('sha256')
        .update(`${channelId}:${keys.join(',')}`)
        .digest('hex');

export interface LoadedAudience extends LoadedCampaign {
  category: 'MARKETING' | 'UTILITY';
  /** In order, the first one first. */
  messages: LoadedMessage[];
  /** The first message's. */
  template: WhatsAppMessageTemplate | null;
  messageId: string | null;
  rules: MessageRules;
  audience: SortedAudience;
}

@Injectable()
export class CampaignAudienceService {
  private readonly logger = new Logger(CampaignAudienceService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly numbers: WhatsAppNewMessageService,
  ) {}

  files(workspaceId: string): Promise<UsedFileDto[]> {
    return this.guarded('files', workspaceId, () =>
      loadUsedFiles(this.db, workspaceId),
    );
  }

  earlier(workspaceId: string): Promise<EarlierCampaignDto[]> {
    return this.guarded('earlier', workspaceId, () =>
      loadEarlier(this.db, workspaceId),
    );
  }

  /** How many different people a choice holds, for its Add button. */
  count(
    workspaceId: string,
    id: string,
    choices: ListChoice[],
  ): Promise<{ people: number }> {
    return this.guarded('count', workspaceId, async () => {
      await loadCampaign(this.db, workspaceId, id);
      return {
        people: await countPeople(this.db, workspaceId, toRows(choices)),
      };
    });
  }

  /** Adds and removes lists; a list that is already there stays once. */
  async changeLists(
    workspaceId: string,
    id: string,
    i: { add: ListChoice[]; remove: ListChoice[] },
    by?: Editor,
  ): Promise<CampaignSummaryDto> {
    const added = toRows(i.add);
    if (i.add.some((c) => c.kind === 'contact' && !c.contactIds?.length)) {
      throw campaignError('CHOOSE_CONTACTS');
    }
    await this.guarded('lists', workspaceId, () =>
      this.db.transaction(async (tx) => {
        await lockEditable(tx, workspaceId, id, by);
        await this.assertLists(tx, workspaceId, id, added);
        for (const c of i.remove) {
          if (c.kind === 'contact' && c.contactIds === undefined) {
            await tx.execute(sql`
              DELETE FROM whatsapp_campaign_sources
               WHERE campaign_id = ${id}::uuid AND kind = 'contact'
                 AND mode = ${c.mode}`);
          }
        }
        await removeSources(tx, id, toRows(i.remove));
        // Picking someone by hand brings them back after "Remove".
        await removeSources(
          tx,
          id,
          added
            .filter((r) => r.kind === 'contact' && r.mode === 'include')
            .map((r) => ({ ...r, mode: 'exclude' })),
        );
        await tx.execute(sql`
          INSERT INTO whatsapp_campaign_sources
            (campaign_id, mode, kind, tag, contact_id, import_id,
             source_campaign_id, source_group)
          SELECT ${id}::uuid, s.mode, s.kind, s.tag, s.contact_id, s.import_id,
                 s.source_campaign_id, s.source_group
            FROM (${givenSources(added)}) s
           WHERE s.kind <> 'contact'
              OR EXISTS (SELECT 1 FROM contacts c
                          WHERE c.id = s.contact_id
                            AND c.workspace_id = ${workspaceId}::uuid)
          ON CONFLICT DO NOTHING`);
        await touch(tx, id);
      }),
    );
    return this.changed(workspaceId, id);
  }

  async summary(
    workspaceId: string,
    id: string,
    now: Date = new Date(),
  ): Promise<CampaignSummaryDto> {
    const { loaded, lists, zone, times } = await this.guarded(
      'summary',
      workspaceId,
      async () => {
        const [loaded, lists, zone] = await Promise.all([
          this.load(this.db, workspaceId, id),
          loadLists(this.db, workspaceId, id),
          loadWorkspaceTimezone(this.db, workspaceId),
        ]);
        const times = await timesOf(this.db, loaded, zone, now);
        return { loaded, lists, zone, times };
      },
    );
    const { wa, audience, messages } = loaded;
    const people = audience.getting.length;
    const isLater = wa.sendMode === 'later' && wa.startAt !== null;
    const wanted = times ? times[0]?.at : isLater ? wa.startAt : null;
    const asked = wanted && wanted > now ? wanted : now;
    const startAt = openStart(asked, zone, wa.quietHours);

    const health = await this.health(workspaceId, wa.channelId);
    const limit = health?.limit ?? null;
    const isKnown =
      limit !== null && (limit.isUnlimited || limit.perDay !== null);
    const { sharing, ...use } = await this.guarded('limit', workspaceId, () =>
      loadLimitUse(this.db, {
        workspaceId,
        wabaId: wa.wabaId,
        campaignId: id,
        startAt,
        perDay: limit?.perDay ?? null,
        timeZone: zone,
        turn: wa.sendMode === 'repeat' ? 0 : 1,
      }),
    );
    const costs = costsOf(loaded, localDateOf(startAt, zone));
    const usd = costs.reduce((sum, m) => sum + (m.cost?.usd ?? 0), 0);
    const plan =
      isKnown && people > 0
        ? planDays({
            people,
            perDay: limit.perDay,
            startAt: asked,
            timeZone: zone,
            quietHours: wa.quietHours,
            ...use,
            offerEnd: offerEndOf(times?.[0]?.rules ?? loaded.rules),
            followUps: messages.slice(1).map(({ message: m }) => ({
              gapDays: m.gapDays ?? 0,
              offerEnd: offerEndOf(m.rules),
            })),
          })
        : null;
    // A repeat is there for months: it only matters on days they both use.
    const sharers = sharing.filter(
      (s) => !s.isRepeat || plan?.days.some((d) => s.days[d.date]),
    );

    return {
      lists,
      audience: audience.summary,
      optInToken: optInTokenOf(wa.channelId, noOptInKeys(audience)),
      cost: costs[0]?.cost ?? null,
      costUpTo:
        people === 0
          ? null
          : Math.round(usd * (times?.length ?? 1) * 10_000) / 10_000,
      messages: costs,
      repeat: times && {
        times: times.length,
        endsOn: times[times.length - 1]?.date ?? null,
        next: times.slice(0, 4).map((t) => ({
          number: t.number,
          at: t.plannedAt.toISOString(),
        })),
        afterOffer: countAfterOffer(times, loaded.rules, zone),
      },
      quality: health?.quality.level ?? 'unknown',
      limit: { isKnown, perDay: limit?.perDay ?? null },
      sharesLimitWith: sharers.map(({ campaignId, name, people }) => ({
        campaignId,
        name,
        people,
      })),
      startsAt: startAt.toISOString(),
      isMovedByQuietHours: startAt > asked,
      plan,
    };
  }

  /** The people behind the numbers, by name. */
  people(
    workspaceId: string,
    id: string,
    q: PeopleQuery,
  ): Promise<CampaignPeopleDto> {
    return this.guarded('people', workspaceId, async () => {
      const [{ audience }, lists] = await Promise.all([
        this.load(this.db, workspaceId, id),
        loadLists(this.db, workspaceId, id),
      ]);
      const labels = new Map(lists.map((l) => [l.id, l.label]));
      labels.set(PICKED, null);
      const matches = matcherOf(q.q);
      const all =
        q.view === 'getting'
          ? audience.getting.map((person) => ({ person, reason: null }))
          : audience.leftOut.filter((l) => !q.reason || l.reason === q.reason);
      const found = all.filter((l) => matches(l.person));
      return {
        total: found.length,
        items: found
          .slice(q.offset, q.offset + q.limit)
          .map(({ person, reason }) => ({
            contactId: person.contactId,
            name: person.name,
            phone: person.phone,
            email: person.email,
            from: person.lists.map((l) => labels.get(l) ?? null),
            reason,
          })),
      };
    });
  }

  leftOutCsv(
    workspaceId: string,
    id: string,
  ): Promise<{ fileName: string; body: string }> {
    return this.guarded('leftOut', workspaceId, async () => {
      const { audience } = await this.load(this.db, workspaceId, id);
      return {
        fileName: `left-out-${new Date().toISOString().slice(0, 10)}.csv`,
        body: toCsv(
          ['Name', 'Phone', 'Email', 'Reason'],
          audience.leftOut.map(({ person: p, reason }) => [
            p.name,
            p.phone,
            p.email,
            REASON_WORDS[reason],
          ]),
        ),
      };
    });
  }

  /**
   * Records that everyone left out for a missing opt-in agreed. `token`
   * names the people and the number the user read and ticked: when either is
   * different now, nothing is saved and they are asked again.
   */
  async confirmOptIn(
    workspaceId: string,
    userId: string,
    id: string,
    token: string,
    by?: Editor,
  ): Promise<CampaignSummaryDto> {
    await this.guarded('optIn', workspaceId, () =>
      this.db.transaction(async (tx) => {
        await lockEditable(tx, workspaceId, id, by);
        const { wa, audience } = await this.load(tx, workspaceId, id);
        if (wa.channelId === null) throw campaignError('NUMBER_NOT_FOUND');
        const keys = noOptInKeys(audience);
        if (optInTokenOf(wa.channelId, keys) !== token) {
          throw campaignError('PEOPLE_CHANGED', { people: keys.length });
        }
        await tx.execute(sql`
          INSERT INTO whatsapp_contact_consents
            (channel_id, contact_key, consented_by_user_id, source)
          SELECT ${wa.channelId}::int, k.key, ${userId}::uuid, 'dialog'
            FROM jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb) AS k(key)
          ON CONFLICT (channel_id, contact_key) DO NOTHING`);
      }),
    );
    return this.changed(workspaceId, id);
  }

  /** Other campaigns plan around how many a scheduled one goes to. */
  /** After any edit: a scheduled campaign plans for the people it has now. */
  async changed(workspaceId: string, id: string): Promise<CampaignSummaryDto> {
    const summary = await this.summary(workspaceId, id);
    await this.guarded('planned', workspaceId, () =>
      this.db.execute(sql`
        UPDATE whatsapp_campaigns w SET planned_people = ${summary.audience.people}::int
          FROM campaigns c
         WHERE w.campaign_id = ${id}::uuid AND c.id = w.campaign_id
           AND c.status = 'scheduled'`),
    );
    return summary;
  }

  /** The campaign with its people as they are now, sorted into who gets it. */
  async load(
    db: DbType | Tx,
    workspaceId: string,
    id: string,
  ): Promise<LoadedAudience> {
    const row = await loadCampaign(db, workspaceId, id);
    const messages = await loadMessages(db, id);
    const [first] = messages;
    // Without a template yet, the stricter and dearer kind is assumed.
    const category =
      first?.template?.category === 'UTILITY' ? 'UTILITY' : 'MARKETING';
    const people = await loadAudience(db, {
      workspaceId,
      campaignId: id,
      wabaId: row.wa.wabaId,
      channelId: row.wa.channelId,
      skipRecentDays: row.wa.skipRecentDays,
    });
    return {
      ...row,
      category,
      messages,
      template: first?.template ?? null,
      messageId: first?.message.id ?? null,
      rules: first?.message.rules ?? { blanks: [] },
      audience: sortAudience(people, { isMarketing: category === 'MARKETING' }),
    };
  }

  /** A file or campaign of this workspace, never the campaign itself. */
  private async assertLists(
    tx: Tx,
    workspaceId: string,
    id: string,
    rows: SourceRow[],
  ): Promise<void> {
    const res = await tx.execute<{ missing: number }>(sql`
      SELECT count(*)::int AS missing FROM (${givenSources(rows)}) s
       WHERE (s.kind = 'file' AND NOT EXISTS (
                SELECT 1 FROM contact_imports i
                 WHERE i.id = s.import_id AND i.workspace_id = ${workspaceId}::uuid))
          OR (s.kind = 'campaign' AND NOT EXISTS (
                SELECT 1 FROM campaigns c
                 WHERE c.id = s.source_campaign_id AND c.type = 'whatsapp'
                   AND c.id <> ${id}::uuid
                   AND c.workspace_id = ${workspaceId}::uuid))`);
    if (Number(res.rows[0]?.missing ?? 0) > 0) {
      throw campaignError('LIST_NOT_FOUND');
    }
  }

  /** Quality and limit, or null: the screen then says Meta didn't answer. */
  private async health(
    workspaceId: string,
    channelId: number | null,
  ): Promise<MessagingHealthDto | null> {
    if (channelId === null) return null;
    try {
      return await this.numbers.health(workspaceId, channelId);
    } catch {
      return null; // logged there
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

/** The times a repeat still has; null when it isn't one, or has no end yet. */
async function timesOf(
  db: DbType,
  loaded: LoadedAudience,
  timeZone: string,
  now: Date,
): Promise<TimeToCome[] | null> {
  const { sendMode, repeat, repeatFrom, quietHours } = loaded.wa;
  if (sendMode !== 'repeat' || !repeat) return null;
  if (repeatFrom) return timesToCome(db, loaded, timeZone, now);
  const first = firstRepeatTime(repeat, now, timeZone);
  if (!first) return [];
  return repeatTimes(repeat, first.date, timeZone).map((t) => ({
    ...t,
    plannedAt: openStart(t.at, timeZone, quietHours),
    rules: null,
  }));
}

/** Times that would come after the offer in the message has ended. */
function countAfterOffer(
  times: TimeToCome[],
  now: MessageRules,
  timeZone: string,
): number {
  let rules = now;
  return times.filter((t) => {
    // Other words for one time are the words of the next ones too.
    rules = t.rules ?? rules;
    return hasOfferEnded(rules, t.plannedAt, timeZone);
  }).length;
}

/** What each message costs when everyone who can gets it. */
function costsOf(
  { messages, category, audience }: LoadedAudience,
  startsOn: string,
): CampaignSummaryDto['messages'] {
  const phones = audience.getting.flatMap((p) => (p.phone ? [p.phone] : []));
  let day = startsOn;
  return messages.map(({ message, template }, i) => {
    if (i > 0) day = addDays(day, message.gapDays ?? 0);
    const own = template?.category === 'UTILITY' ? 'UTILITY' : 'MARKETING';
    const kind = i === 0 ? category : own;
    const getting =
      i > 0 && kind === 'MARKETING'
        ? phones.filter((p) => !isUsNumber(p))
        : phones;
    return {
      id: message.id,
      position: message.position,
      people: getting.length,
      cost: getting.length === 0 ? null : costOf(getting, kind, day),
    };
  });
}

async function removeSources(
  tx: Tx,
  id: string,
  rows: SourceRow[],
): Promise<void> {
  if (rows.length === 0) return;
  await tx.execute(sql`
    DELETE FROM whatsapp_campaign_sources w
     USING (${givenSources(rows)}) s
     WHERE w.campaign_id = ${id}::uuid AND w.mode = s.mode AND w.kind = s.kind
       AND lower(w.tag) IS NOT DISTINCT FROM lower(s.tag)
       AND w.contact_id IS NOT DISTINCT FROM s.contact_id
       AND w.import_id IS NOT DISTINCT FROM s.import_id
       AND w.source_campaign_id IS NOT DISTINCT FROM s.source_campaign_id
       AND w.source_group IS NOT DISTINCT FROM s.source_group`);
}
