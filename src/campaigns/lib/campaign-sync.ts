import type {
  CampaignScheduleJson,
  CampaignSlotContent,
  CampaignSyncJson,
  ChannelDayContentJson,
} from '../../drizzle/schema/campaigns.schema';
import { computeSlotSchedule } from '../campaign-schedule.util';

/** The parts of a post every channel shares when the whole campaign is synced. */
const SHARED_KEYS = [
  'mode',
  'caption',
  'media',
  'templateIds',
  'templateValues',
  'aiSubState',
] as const satisfies readonly (keyof ChannelDayContentJson)[];

/** A channel's own format and settings. */
const CHANNEL_KEYS = [
  'postType',
  'threadParts',
  'poll',
  'platformSpecific',
  'variationPick',
  'destination',
] as const satisfies readonly (keyof ChannelDayContentJson)[];

const CONTENT_KEYS = [...SHARED_KEYS, ...CHANNEL_KEYS];
type ContentKey = (typeof CONTENT_KEYS)[number];

export const SYNC_OFF: CampaignSyncJson = { mode: 'off', channelIds: [] };

export type SyncSlot = Pick<
  CampaignSlotContent,
  'id' | 'date' | 'channelId' | 'time' | 'content' | 'slotStatus' | 'syncOwn'
>;

export type IsFilled = (content: ChannelDayContentJson) => boolean;

/** Rows from before the column, and test rows, have no `sync`. */
export function readSync(
  sync: CampaignSyncJson | null | undefined,
): CampaignSyncJson {
  return sync ?? SYNC_OFF;
}

export function isChannelSynced(
  sync: CampaignSyncJson,
  channelId: string,
): boolean {
  if (sync.mode === 'all') return true;
  return sync.mode === 'channels' && sync.channelIds.includes(channelId);
}

/** How a slot stands to the sync; undefined when its channel is not synced. */
export function slotSyncState(
  sync: CampaignSyncJson,
  slot: Pick<SyncSlot, 'channelId' | 'syncOwn'>,
): 'shared' | 'own' | undefined {
  if (!isChannelSynced(sync, slot.channelId)) return undefined;
  return slot.syncOwn ? 'own' : 'shared';
}

/** Postgres returns jsonb with its keys in one order, so equal values match. */
function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function copyKeys(
  target: ChannelDayContentJson,
  source: ChannelDayContentJson,
  keys: readonly ContentKey[],
): ChannelDayContentJson {
  const next: Record<string, unknown> = { ...target };
  for (const key of keys) {
    if (source[key] === undefined) delete next[key];
    else next[key] = source[key];
  }
  return next as unknown as ChannelDayContentJson;
}

function sameContent(
  a: ChannelDayContentJson,
  b: ChannelDayContentJson,
  keys: readonly ContentKey[] = CONTENT_KEYS,
): boolean {
  return keys.every((key) => same(a[key], b[key]));
}

const byDate = (a: SyncSlot, b: SyncSlot) =>
  a.date.localeCompare(b.date) || a.time.localeCompare(b.time);

// ── Editing a synced post ──────────────────────────────────────────────────

/**
 * The other days one edit also lands on, with their new content. Only what the
 * edit changed is carried over, and only onto posts that have not gone out.
 */
export function siblingEdits<T extends SyncSlot>(params: {
  sync: CampaignSyncJson;
  slot: SyncSlot;
  next: ChannelDayContentJson;
  slots: T[];
  openStatuses: readonly string[];
}): { slot: T; content: ChannelDayContentJson }[] {
  const { sync, slot, next, slots, openStatuses } = params;
  if (slotSyncState(sync, slot) !== 'shared') return [];

  const changed = CONTENT_KEYS.filter((k) => !same(slot.content[k], next[k]));
  if (changed.length === 0) return [];
  const changedShared = changed.filter((k) =>
    (SHARED_KEYS as readonly string[]).includes(k),
  );

  return slots
    .filter(
      (s) =>
        s.id !== slot.id &&
        slotSyncState(sync, s) === 'shared' &&
        (sync.mode === 'all' || s.channelId === slot.channelId) &&
        openStatuses.includes(s.slotStatus),
    )
    .map((s) => ({
      slot: s,
      content: copyKeys(
        s.content,
        next,
        s.channelId === slot.channelId ? changed : changedShared,
      ),
    }))
    .filter(({ slot: s, content }) => !sameContent(s.content, content));
}

// ── Days ───────────────────────────────────────────────────────────────────

/** Every day the campaign posts on, whether or not its time has passed. */
export function postingDates(schedule: CampaignScheduleJson): string[] {
  if (schedule.type !== 'bulk') return [];
  const dates: string[] = [];
  const end = Date.parse(`${schedule.endDate}T00:00:00Z`);
  let at = Date.parse(`${schedule.startDate}T00:00:00Z`);
  while (at <= end) {
    dates.push(new Date(at).toISOString().slice(0, 10));
    at += 86_400_000;
  }
  const { due, pastDue } = computeSlotSchedule(
    schedule,
    dates.map((date) => ({ date, time: schedule.defaultTime })),
    new Date(0),
  );
  return [...due, ...pastDue].map((d) => d.date);
}

/** Of `dates`, the ones that can still go out at the campaign's time. */
function upcoming(
  schedule: CampaignScheduleJson,
  dates: string[],
  now: Date,
): string[] {
  if (schedule.type !== 'bulk') return [];
  const slots = dates.map((date) => ({ date, time: schedule.defaultTime }));
  return computeSlotSchedule(schedule, slots, now).due.map((d) => d.date);
}

export interface NewSlot {
  date: string;
  channelId: string;
  content: ChannelDayContentJson;
}

/** The posts a synced campaign is missing on `dates`, copied from its synced days. */
export function missingSlots(params: {
  sync: CampaignSyncJson;
  schedule: CampaignScheduleJson;
  slots: SyncSlot[];
  dates: string[];
  now: Date;
  /** Only this channel; every synced one when absent. */
  channelId?: string;
}): NewSlot[] {
  const { sync, schedule, slots, dates, now, channelId } = params;
  const channels = [...new Set(slots.map((s) => s.channelId))].filter(
    (id) => isChannelSynced(sync, id) && (!channelId || id === channelId),
  );
  const open = upcoming(schedule, dates, now);
  return channels.flatMap((id) => {
    const content = syncedContent(sync, slots, id);
    if (!content) return [];
    const taken = new Set(
      slots.filter((s) => s.channelId === id).map((s) => s.date),
    );
    return open
      .filter((date) => !taken.has(date))
      .map((date) => ({ date, channelId: id, content }));
  });
}

/** What a channel's synced days say now. Days not out yet win over old ones. */
export function syncedContent(
  sync: CampaignSyncJson,
  slots: SyncSlot[],
  channelId: string,
): ChannelDayContentJson | null {
  const shared = slots
    .filter((s) => slotSyncState(sync, s) === 'shared')
    .sort(byDate);
  const pick = (rows: SyncSlot[]) =>
    rows.find((s) => s.slotStatus === 'pending') ?? rows[0];
  return pick(shared.filter((s) => s.channelId === channelId))?.content ?? null;
}

/** The caption and media the whole campaign shares, onto a channel's own post. */
export function withCampaignPost(
  sync: CampaignSyncJson,
  slots: SyncSlot[],
  content: ChannelDayContentJson,
): ChannelDayContentJson {
  if (sync.mode !== 'all') return content;
  const shared = slots
    .filter((s) => slotSyncState(sync, s) === 'shared')
    .sort(byDate);
  const source = shared.find((s) => s.slotStatus === 'pending') ?? shared[0];
  return source ? copyKeys(content, source.content, SHARED_KEYS) : content;
}

// ── Turning sync on ────────────────────────────────────────────────────────

export interface SyncChoice {
  /** The written post that goes on every day. */
  source?: { date: string; channelId: string };
  /** Leave days that already have a different post as they are. */
  keepWritten?: boolean;
}

export interface SyncConflict {
  /** The channel whose days differ; null when it is the whole campaign. */
  channelId: string | null;
  /** The written days, each with its post. */
  written: {
    date: string;
    channelId: string;
    caption: string;
    mediaCount: number;
  }[];
  /** Days with no post yet. */
  emptyDays: number;
}

export type SyncPlan =
  | { conflict: SyncConflict }
  | {
      conflict: null;
      edits: { id: string; content: ChannelDayContentJson }[];
      inserts: NewSlot[];
      /** Slots whose `syncOwn` changes, by the value it changes to. */
      own: string[];
      shared: string[];
    };

/**
 * What turning a sync on (or changing it) writes. A channel that was synced
 * before is left as it is; a new one gets one post on every day. When its days
 * already say different things, nothing is planned until the person chose.
 */
export function planSync(params: {
  schedule: CampaignScheduleJson;
  slots: SyncSlot[];
  current: CampaignSyncJson;
  next: CampaignSyncJson;
  choice: SyncChoice;
  isFilled: IsFilled;
  now: Date;
}): SyncPlan {
  const { schedule, slots, current, next, choice, isFilled, now } = params;
  const dates = postingDates(schedule);
  const plan = {
    conflict: null,
    edits: [] as { id: string; content: ChannelDayContentJson }[],
    inserts: [] as NewSlot[],
    own: [] as string[],
    shared: [] as string[],
  };

  // A channel that leaves the sync has no "own" days to remember.
  for (const s of slots) {
    if (s.syncOwn && !isChannelSynced(next, s.channelId))
      plan.shared.push(s.id);
  }
  if (next.mode === 'off') return plan;

  const isWhole = next.mode === 'all';
  if (isWhole && current.mode === 'all') return plan;

  // Days a person took out of a sync that goes on stay out of it.
  const staysOwn = (s: SyncSlot) =>
    s.syncOwn && isChannelSynced(current, s.channelId);
  const fresh = [...new Set(slots.map((s) => s.channelId))].filter(
    (id) =>
      isChannelSynced(next, id) && (isWhole || !isChannelSynced(current, id)),
  );
  const groups = isWhole ? [fresh] : fresh.map((id) => [id]);
  const keys = isWhole ? SHARED_KEYS : CONTENT_KEYS;

  for (const channelIds of groups) {
    const rows = slots
      .filter((s) => channelIds.includes(s.channelId) && !staysOwn(s))
      .sort(byDate);
    // A post that is out, going out or failed is history: never rewritten.
    const open = rows.filter((s) => s.slotStatus === 'pending');
    const written = open.filter((s) => isFilled(s.content));

    const chosen = choice.source
      ? written.find(
          (s) =>
            s.date === choice.source!.date &&
            s.channelId === choice.source!.channelId,
        )
      : undefined;
    const differs = written.some(
      (s) => !sameContent(s.content, written[0].content, keys),
    );
    if (differs && !chosen) {
      return {
        conflict: {
          channelId: isWhole ? null : channelIds[0],
          written: written.map((s) => ({
            date: s.date,
            channelId: s.channelId,
            caption: s.content.caption.slice(0, 200),
            mediaCount: (s.content.media ?? []).length,
          })),
          emptyDays: emptyDayCount(upcoming(schedule, dates, now), written),
        },
      };
    }
    const source = chosen ?? written[0];

    for (const channelId of channelIds) {
      const mine = rows.filter((s) => s.channelId === channelId);
      const base =
        mine.find((s) => s.date === source?.date && isFilled(s.content)) ??
        mine.find((s) => s.slotStatus === 'pending' && isFilled(s.content)) ??
        mine.find((s) => s.slotStatus === 'pending') ??
        mine[0];
      if (!base) continue;
      const content = source
        ? copyKeys(base.content, source.content, keys)
        : base.content;

      for (const s of mine) {
        if (s.slotStatus !== 'pending') continue;
        const isDifferent =
          !!source && !sameContent(s.content, source.content, keys);
        if (choice.keepWritten && isFilled(s.content) && isDifferent) {
          if (!s.syncOwn) plan.own.push(s.id);
          continue;
        }
        if (s.syncOwn) plan.shared.push(s.id);
        // A written day of a whole campaign keeps its channel's settings.
        const nextContent = !source
          ? s.content
          : isFilled(s.content)
            ? copyKeys(s.content, source.content, keys)
            : content;
        if (!sameContent(s.content, nextContent)) {
          plan.edits.push({ id: s.id, content: nextContent });
        }
      }

      const taken = new Set(
        slots.filter((s) => s.channelId === channelId).map((s) => s.date),
      );
      for (const date of upcoming(schedule, dates, now)) {
        if (!taken.has(date)) plan.inserts.push({ date, channelId, content });
      }
    }
  }

  return plan;
}

function emptyDayCount(dates: string[], written: SyncSlot[]): number {
  const taken = new Set(written.map((s) => s.date));
  return dates.filter((d) => !taken.has(d)).length;
}
