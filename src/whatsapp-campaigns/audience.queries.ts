// The people behind a campaign's lists, read in one statement.
//
// Hand-written SQL: a person can be in many lists, so each list is turned into
// contacts first and then grouped by contact. A workspace has at most 10,000
// contacts, so the whole audience fits in one read; the reasons are decided in
// lib/audience.ts. EVERY list is joined to contacts of this workspace, which
// is what keeps another workspace's file, contact or campaign out.

import { sql, type SQL } from 'drizzle-orm';
import type { DbType } from '../drizzle/db';
import type {
  AudienceKind,
  AudienceMode,
  EarlierGroup,
  QuietHours,
  Repeat,
} from '../drizzle/schema/whatsapp-campaigns.schema';
import type { AudiencePerson } from './lib/audience';
import { openStart, planDays } from './lib/day-plan';
import { repeatTimes } from './lib/repeat-times';
import type {
  CampaignListDto,
  EarlierCampaignDto,
  UsedFileDto,
} from './types/campaign-api.types';

export type Tx = Parameters<Parameters<DbType['transaction']>[0]>[0];
type Db = DbType | Tx;

/** The name hand-picked contacts carry in `AudiencePerson.lists`. */
export const PICKED = 'contacts';

const FILES_MAX = 50;
const EARLIER_MAX = 50;

/** One list as it is stored: a hand-picked contact is a row of its own. */
export interface SourceRow {
  mode: AudienceMode;
  kind: AudienceKind;
  tag: string | null;
  contact_id: string | null;
  import_id: string | null;
  source_campaign_id: string | null;
  source_group: EarlierGroup | null;
}

const storedSources = (campaignId: string): SQL => sql`
  SELECT id::text AS id, mode, kind, tag, contact_id, import_id,
         source_campaign_id, source_group
    FROM whatsapp_campaign_sources
   WHERE campaign_id = ${campaignId}::uuid`;

/** Lists travel as one JSON parameter: drizzle spreads a JS array. */
export const givenSources = (rows: SourceRow[]): SQL => sql`
  SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      AS g(id text, mode text, kind text, tag text, contact_id uuid,
           import_id uuid, source_campaign_id uuid, source_group text)`;

/**
 * Who an earlier campaign reached, one row per phone. A repeat or a follow-up
 * can reach a person more than once: replying to any of them is a reply.
 */
const reached = (workspaceId: string): SQL => sql`
  SELECT campaign_id, phone_e164,
         bool_or(read_at IS NOT NULL) AS has_read,
         bool_or(replied_at IS NOT NULL) AS has_replied,
         min(sent_at) AS first_sent_at, max(sent_at) AS last_sent_at
    FROM whatsapp_campaign_recipients
   WHERE workspace_id = ${workspaceId}::uuid
     AND (delivered_at IS NOT NULL OR read_at IS NOT NULL OR replied_at IS NOT NULL)
   GROUP BY campaign_id, phone_e164`;

/** The contacts of each list in `src`. */
const members = (workspaceId: string): SQL => sql`
  SELECT s.id, s.mode, s.kind, c.id AS contact_id
    FROM src s JOIN contacts c ON c.workspace_id = ${workspaceId}::uuid
     AND EXISTS (SELECT 1 FROM unnest(c.tags) t WHERE lower(t) = lower(s.tag))
   WHERE s.kind = 'tag'
  UNION ALL
  SELECT s.id, s.mode, s.kind, c.id
    FROM src s JOIN contacts c
      ON c.id = s.contact_id AND c.workspace_id = ${workspaceId}::uuid
   WHERE s.kind = 'contact'
  UNION ALL
  SELECT s.id, s.mode, s.kind, c.id
    FROM src s JOIN contact_import_members m ON m.import_id = s.import_id
    JOIN contacts c ON c.id = m.contact_id AND c.workspace_id = ${workspaceId}::uuid
   WHERE s.kind = 'file'
  UNION ALL
  SELECT s.id, s.mode, s.kind, c.id
    FROM src s JOIN reached r ON r.campaign_id = s.source_campaign_id
     AND CASE s.source_group
           WHEN 'everyone' THEN true
           WHEN 'replied' THEN r.has_replied
           WHEN 'read_no_reply' THEN r.has_read AND NOT r.has_replied
           ELSE NOT r.has_read AND NOT r.has_replied
         END
    JOIN contacts c ON c.workspace_id = ${workspaceId}::uuid
     AND c.phone_e164 = r.phone_e164
   WHERE s.kind = 'campaign'`;

export interface AudienceContext {
  workspaceId: string;
  campaignId: string;
  wabaId: string;
  /** Null when the number is gone: then nobody has an opt-in on it. */
  channelId: number | null;
  skipRecentDays: number | null;
}

/** Everyone in the campaign's lists, by name, with what decides a reason. */
export async function loadAudience(
  db: Db,
  c: AudienceContext,
): Promise<AudiencePerson[]> {
  const res = await db.execute<{
    id: string;
    name: string | null;
    email: string | null;
    phone_e164: string | null;
    lists: string[];
    is_removed: boolean;
    has_left_out_tag: boolean;
    has_stopped: boolean;
    is_recent: boolean;
    has_opt_in: boolean;
  }>(sql`
    WITH src AS (${storedSources(c.campaignId)}),
    reached AS (${reached(c.workspaceId)}),
    members AS (${members(c.workspaceId)}),
    chosen AS (
      SELECT contact_id,
             array_agg(DISTINCT CASE WHEN kind = 'contact' THEN ${PICKED}::text ELSE id END)
               FILTER (WHERE mode = 'include') AS lists,
             bool_or(mode = 'exclude' AND kind = 'contact') AS is_removed,
             bool_or(mode = 'exclude' AND kind <> 'contact') AS has_left_out_tag
        FROM members GROUP BY contact_id
      HAVING bool_or(mode = 'include')
    )
    SELECT p.id, p.name, p.email, p.phone_e164, to_jsonb(ch.lists) AS lists,
           ch.is_removed, ch.has_left_out_tag,
           EXISTS (SELECT 1 FROM whatsapp_marketing_stops st
                    WHERE st.waba_id = ${c.wabaId}
                      AND st.phone_e164 = p.phone_e164) AS has_stopped,
           EXISTS (SELECT 1 FROM whatsapp_campaign_recipients r
                    WHERE r.workspace_id = p.workspace_id
                      AND r.phone_e164 = p.phone_e164
                      AND r.campaign_id <> ${c.campaignId}::uuid
                      AND r.state <> 'failed'
                      AND r.sent_at > now() - make_interval(days => ${c.skipRecentDays}::int)
                  ) AS is_recent,
           EXISTS (SELECT 1 FROM whatsapp_contact_consents w
                    WHERE w.channel_id = ${c.channelId}::int
                      AND w.contact_key = substr(p.phone_e164, 2)) AS has_opt_in
      FROM chosen ch JOIN contacts p ON p.id = ch.contact_id
     ORDER BY lower(p.name) ASC NULLS LAST, p.id
  `);
  return res.rows.map((r) => ({
    contactId: r.id,
    name: r.name,
    email: r.email,
    phone: r.phone_e164,
    lists: r.lists,
    isRemoved: r.is_removed,
    hasLeftOutTag: r.has_left_out_tag,
    hasStopped: r.has_stopped,
    isRecent: r.is_recent,
    hasOptIn: r.has_opt_in,
  }));
}

/** How many different people these lists hold, before anyone is left out. */
export async function countPeople(
  db: Db,
  workspaceId: string,
  rows: SourceRow[],
): Promise<number> {
  const res = await db.execute<{ n: number }>(sql`
    WITH src AS (${givenSources(rows)}),
    reached AS (${reached(workspaceId)}),
    members AS (${members(workspaceId)})
    SELECT count(DISTINCT contact_id)::int AS n FROM members
  `);
  return Number(res.rows[0]?.n ?? 0);
}

/** The campaign's lists in the order they were added; picks are one entry. */
export async function loadLists(
  db: Db,
  workspaceId: string,
  campaignId: string,
): Promise<CampaignListDto[]> {
  const res = await db.execute<{
    id: string;
    mode: AudienceMode;
    kind: AudienceKind;
    tag: string | null;
    import_id: string | null;
    source_campaign_id: string | null;
    source_group: EarlierGroup | null;
    label: string | null;
    imported_at: Date | string | null;
    people: number;
  }>(sql`
    WITH src AS (${storedSources(campaignId)}),
    reached AS (${reached(workspaceId)}),
    members AS (${members(workspaceId)}),
    sizes AS (
      SELECT CASE WHEN kind = 'contact' THEN ${PICKED}::text ELSE id END AS id,
             mode, count(DISTINCT contact_id)::int AS people
        FROM members GROUP BY 1, 2
    ),
    lists AS (
      SELECT CASE WHEN kind = 'contact' THEN ${PICKED}::text ELSE id::text END AS id,
             mode, kind, tag, import_id, source_campaign_id, source_group,
             min(created_at) AS added_at
        FROM whatsapp_campaign_sources
       WHERE campaign_id = ${campaignId}::uuid
       GROUP BY 1, 2, 3, 4, 5, 6, 7
    )
    SELECT l.id, l.mode, l.kind, l.tag, l.import_id, l.source_campaign_id,
           l.source_group, COALESCE(l.tag, i.file_name, c.name) AS label,
           i.created_at AS imported_at, COALESCE(z.people, 0) AS people
      FROM lists l
      LEFT JOIN sizes z ON z.id = l.id AND z.mode = l.mode
      LEFT JOIN contact_imports i ON i.id = l.import_id
      LEFT JOIN campaigns c ON c.id = l.source_campaign_id
     ORDER BY l.added_at, l.id
  `);
  return res.rows.map((r) => ({
    id: r.id,
    mode: r.mode,
    kind: r.kind,
    tag: r.tag,
    importId: r.import_id,
    campaignId: r.source_campaign_id,
    group: r.source_group,
    label: r.label,
    importedAt: r.imported_at ? new Date(r.imported_at).toISOString() : null,
    people: Number(r.people),
  }));
}

/** Finished imports that still have people, newest first. */
export async function loadUsedFiles(
  db: Db,
  workspaceId: string,
): Promise<UsedFileDto[]> {
  const res = await db.execute<{
    id: string;
    file_name: string;
    created_at: Date | string;
    people: number;
  }>(sql`
    SELECT i.id, i.file_name, i.created_at, count(*)::int AS people
      FROM contact_imports i JOIN contact_import_members m ON m.import_id = i.id
     WHERE i.workspace_id = ${workspaceId}::uuid AND i.status = 'finished'
     GROUP BY i.id
     ORDER BY i.created_at DESC, i.id
     LIMIT ${FILES_MAX}::int
  `);
  return res.rows.map((r) => ({
    importId: r.id,
    fileName: r.file_name,
    importedAt: new Date(r.created_at).toISOString(),
    people: Number(r.people),
  }));
}

/**
 * Campaigns that reached someone, newest first. The groups count people who
 * are still in Contacts: that is how many choosing the group adds.
 */
export async function loadEarlier(
  db: Db,
  workspaceId: string,
): Promise<EarlierCampaignDto[]> {
  const res = await db.execute<{
    id: string;
    name: string;
    first_sent_at: Date | string;
    last_sent_at: Date | string;
    everyone: number;
    replied: number;
    read_no_reply: number;
  }>(sql`
    WITH reached AS (${reached(workspaceId)})
    SELECT c.id, c.name, min(r.first_sent_at) AS first_sent_at,
           max(r.last_sent_at) AS last_sent_at,
           count(*)::int AS everyone,
           (count(*) FILTER (WHERE r.has_replied))::int AS replied,
           (count(*) FILTER (WHERE r.has_read AND NOT r.has_replied))::int AS read_no_reply
      FROM reached r
      JOIN campaigns c ON c.id = r.campaign_id AND c.workspace_id = ${workspaceId}::uuid
      JOIN contacts p ON p.workspace_id = c.workspace_id AND p.phone_e164 = r.phone_e164
     GROUP BY c.id
    HAVING max(r.last_sent_at) IS NOT NULL
     ORDER BY max(r.last_sent_at) DESC, c.id
     LIMIT ${EARLIER_MAX}::int
  `);
  return res.rows.map((r) => {
    const everyone = Number(r.everyone);
    const replied = Number(r.replied);
    const readNoReply = Number(r.read_no_reply);
    return {
      campaignId: r.id,
      name: r.name,
      firstSentAt: new Date(r.first_sent_at).toISOString(),
      lastSentAt: new Date(r.last_sent_at).toISOString(),
      groups: {
        everyone,
        replied,
        read_no_reply: readNoReply,
        no_read: everyone - replied - readNoReply,
      },
    };
  });
}

/** The accounts that share this one's daily limit, itself included. */
export const sharedAccounts = (wabaId: string): SQL => sql`
  SELECT ${wabaId}::text
  UNION
  SELECT a.waba_id::text
    FROM whatsapp_accounts me JOIN whatsapp_accounts a ON a.limit_key = me.limit_key
   WHERE me.waba_id = ${wabaId}`;

/**
 * Whose turn it is on a full day: a repeat's, then people who haven't heard
 * from the campaign yet, then follow-ups.
 */
export type Turn = 0 | 1 | 2;

/** `w` and `m` name a campaign and one of its messages in the statement. */
export const turnOf = (w: string, m: string): SQL =>
  sql.raw(
    `(CASE WHEN ${w}.send_mode = 'repeat' THEN 0 WHEN ${m}.position = 1 THEN 1 ELSE 2 END)`,
  );

/** Different people messaged by these accounts in the 24 hours before `at`. */
export async function countUsed(
  db: Db,
  wabaId: string,
  at: Date,
): Promise<number> {
  const res = await db.execute<{ n: number }>(sql`
    SELECT count(DISTINCT phone_e164)::int AS n
      FROM whatsapp_send_ledger
     WHERE limit_key IN (${sharedAccounts(wabaId)})
       AND sent_at > ${at.toISOString()}::timestamptz - interval '24 hours'
  `);
  return Number(res.rows[0]?.n ?? 0);
}

export interface LimitUse {
  /** People other campaigns have planned, by day. */
  others: Record<string, number>;
  usedBefore: number;
  /** This workspace's campaigns among them; of a repeat, one time's people. */
  sharing: LimitSharer[];
}

export interface LimitSharer {
  campaignId: string;
  name: string;
  people: number;
  isRepeat: boolean;
  /** Its people by the day they are expected to go. */
  days: Record<string, number>;
}

/**
 * What already uses the daily limit when this campaign starts: people of
 * campaigns that are sending, campaigns scheduled to start before it, every
 * coming time of a repeat, and people messaged in the 24 hours before. Whoever
 * comes after "turn" is left out: they make room. The limit belongs to the business at
 * Meta, so other workspaces that share it count too; only totals of theirs
 * leave this function.
 */
export async function loadLimitUse(
  db: Db,
  i: {
    workspaceId: string;
    wabaId: string;
    campaignId: string;
    startAt: Date;
    /** Null = unlimited. */
    perDay: number | null;
    timeZone: string;
    turn: Turn;
  },
): Promise<LimitUse> {
  const res = await db.execute<{
    id: string;
    name: string;
    is_mine: boolean;
    day: string | null;
    start_at: Date | string | null;
    people: number;
    repeat: Repeat | null;
    repeat_from: string | null;
    quiet_hours: QuietHours | null;
    gone: number[] | null;
  }>(sql`
    SELECT c.id, c.name, c.workspace_id = ${i.workspaceId}::uuid AS is_mine,
           r.planned_on::text AS day, NULL::timestamptz AS start_at,
           count(*)::int AS people, NULL::jsonb AS repeat,
           NULL::text AS repeat_from, NULL::jsonb AS quiet_hours,
           NULL::jsonb AS gone
      FROM whatsapp_campaigns w
      JOIN campaigns c ON c.id = w.campaign_id AND c.status = 'active'
      JOIN workspace ws ON ws.id = c.workspace_id AND ws.deleted_at IS NULL
      JOIN whatsapp_campaign_recipients r ON r.campaign_id = c.id
       AND r.state IN ('waiting', 'claimed', 'checking')
       AND r.planned_on IS NOT NULL
      JOIN whatsapp_campaign_messages m ON m.id = r.message_id
     WHERE w.waba_id IN (${sharedAccounts(i.wabaId)})
       AND c.id <> ${i.campaignId}::uuid AND ${turnOf('w', 'm')} <= ${i.turn}::int
     GROUP BY c.id, r.planned_on
    UNION ALL
    SELECT c.id, c.name, c.workspace_id = ${i.workspaceId}::uuid, NULL,
           w.start_at, w.planned_people, NULL, NULL, NULL, NULL
      FROM whatsapp_campaigns w
      JOIN campaigns c ON c.id = w.campaign_id AND c.status = 'scheduled'
      JOIN workspace ws ON ws.id = c.workspace_id AND ws.deleted_at IS NULL
     WHERE w.waba_id IN (${sharedAccounts(i.wabaId)})
       AND c.id <> ${i.campaignId}::uuid AND w.planned_people > 0
       AND w.send_mode IS DISTINCT FROM 'repeat' AND ${i.turn}::int >= 1
       AND w.start_at <= ${i.startAt.toISOString()}::timestamptz
    UNION ALL
    SELECT c.id, c.name, c.workspace_id = ${i.workspaceId}::uuid, NULL, NULL,
           w.planned_people, w.repeat, w.repeat_from::text, w.quiet_hours,
           (SELECT jsonb_agg(x.number) FROM whatsapp_campaign_runs x
             WHERE x.campaign_id = c.id
               AND (x.started_at IS NOT NULL OR x.skipped_at IS NOT NULL))
      FROM whatsapp_campaigns w
      JOIN campaigns c ON c.id = w.campaign_id AND c.status IN ('scheduled', 'active')
      JOIN workspace ws ON ws.id = c.workspace_id AND ws.deleted_at IS NULL
     WHERE w.waba_id IN (${sharedAccounts(i.wabaId)})
       AND c.id <> ${i.campaignId}::uuid AND w.planned_people > 0
       AND w.send_mode = 'repeat' AND w.repeat_from IS NOT NULL AND w.stopped_at IS NULL
       -- Two repeats on one day: the one that began first goes first.
       AND (${i.turn}::int > 0
            OR (coalesce(w.locked_at, w.start_at), c.id) < (
              SELECT coalesce(me.locked_at, me.start_at, 'infinity'), me.campaign_id
                FROM whatsapp_campaigns me WHERE me.campaign_id = ${i.campaignId}::uuid))
     ORDER BY start_at NULLS FIRST, day
  `);
  const others: Record<string, number> = {};
  const sharing = new Map<string, LimitSharer>();
  for (const r of res.rows) {
    const people = Number(r.people);
    const sharer = sharing.get(r.id) ?? {
      campaignId: r.id,
      name: r.name,
      people: 0,
      isRepeat: r.repeat !== null,
      days: {},
    };
    if (!r.repeat || sharer.people === 0) sharer.people += people;
    if (r.is_mine) sharing.set(r.id, sharer);
    const take = (day: string, n: number) => {
      others[day] = (others[day] ?? 0) + n;
      sharer.days[day] = (sharer.days[day] ?? 0) + n;
    };
    if (r.day !== null) {
      take(r.day, people);
      continue;
    }
    const gone = new Set(r.gone ?? []);
    const starts =
      r.repeat && r.repeat_from
        ? repeatTimes(r.repeat, r.repeat_from, i.timeZone)
            .filter((t) => !gone.has(t.number))
            .map((t) =>
              r.quiet_hours ? openStart(t.at, i.timeZone, r.quiet_hours) : t.at,
            )
        : [new Date(r.start_at!)];
    for (const startAt of starts) {
      const { days } = planDays({
        people,
        perDay: i.perDay,
        startAt,
        timeZone: i.timeZone,
        quietHours: { enabled: false, from: '00:00', to: '00:00' },
        others,
        usedBefore: 0,
        offerEnd: { on: null, at: null },
      });
      for (const d of days) take(d.date, d.people);
    }
  }
  return {
    others,
    usedBefore: await countUsed(db, i.wabaId, i.startAt),
    sharing: [...sharing.values()],
  };
}
