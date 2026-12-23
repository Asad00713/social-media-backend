import type {
  CampaignScheduleJson,
  CampaignSyncJson,
  ChannelDayContentJson,
} from '../../drizzle/schema/campaigns.schema';
import {
  missingSlots,
  planSync,
  postingDates,
  siblingEdits,
  slotSyncState,
  syncedContent,
  SYNC_OFF,
  type SyncChoice,
  type SyncSlot,
} from './campaign-sync';

const FB = '1';
const IG = '2';
const NOW = new Date('2026-10-01T00:00:00Z');
const FB_SYNC: CampaignSyncJson = { mode: 'channels', channelIds: [FB] };
const ALL: CampaignSyncJson = { mode: 'all', channelIds: [] };

// Mon 5 to Sun 11: five posting days with weekends off.
const schedule: CampaignScheduleJson = {
  type: 'bulk',
  startDate: '2026-10-05',
  endDate: '2026-10-11',
  defaultTime: '09:00',
  timezone: 'UTC',
  blackoutDates: [],
  skipWeekends: true,
};

const post = (
  caption: string,
  more: Partial<ChannelDayContentJson> = {},
): ChannelDayContentJson => ({
  mode: 'manual',
  postType: 'text',
  caption,
  media: [],
  threadParts: [],
  templateIds: [],
  ...more,
});

const slot = (
  channelId: string,
  day: number,
  caption: string,
  more: Partial<SyncSlot> = {},
): SyncSlot => ({
  id: `${channelId}-${day}`,
  date: `2026-10-0${day}`,
  channelId,
  time: '09:00',
  content: post(caption),
  slotStatus: 'pending',
  syncOwn: false,
  ...more,
});

const isFilled = (c: ChannelDayContentJson) => c.caption.trim().length > 0;

function plan(
  slots: SyncSlot[],
  next: CampaignSyncJson,
  opts: { current?: CampaignSyncJson; choice?: SyncChoice; now?: Date } = {},
) {
  return planSync({
    schedule,
    slots,
    current: opts.current ?? SYNC_OFF,
    next,
    choice: opts.choice ?? {},
    isFilled,
    now: opts.now ?? NOW,
  });
}

function planned(...args: Parameters<typeof plan>) {
  const result = plan(...args);
  if (result.conflict) throw new Error('unexpected conflict');
  return result;
}

describe('postingDates', () => {
  it('leaves out weekends and blackout dates', () => {
    expect(
      postingDates({ ...schedule, blackoutDates: ['2026-10-06'] }),
    ).toEqual(['2026-10-05', '2026-10-07', '2026-10-08', '2026-10-09']);
  });
});

describe('planSync: selected channels', () => {
  it('puts the one written post on every day, and leaves other channels alone', () => {
    const p = planned([slot(FB, 5, 'Hello'), slot(IG, 5, 'Mine')], FB_SYNC);
    expect(p.edits).toEqual([]);
    expect(p.inserts.map((s) => [s.channelId, s.date])).toEqual([
      [FB, '2026-10-06'],
      [FB, '2026-10-07'],
      [FB, '2026-10-08'],
      [FB, '2026-10-09'],
    ]);
    expect(p.inserts.every((s) => s.content.caption === 'Hello')).toBe(true);
  });

  it('fills a blank day in place', () => {
    const p = planned([slot(FB, 5, 'Hello'), slot(FB, 6, '')], FB_SYNC);
    expect(p.edits).toEqual([{ id: '1-6', content: post('Hello') }]);
  });

  it('asks when the written days differ, and names each of them', () => {
    const p = plan([slot(FB, 5, 'One'), slot(FB, 6, 'Two')], FB_SYNC);
    expect(p.conflict).toEqual({
      channelId: FB,
      written: [
        { date: '2026-10-05', channelId: FB, caption: 'One', mediaCount: 0 },
        { date: '2026-10-06', channelId: FB, caption: 'Two', mediaCount: 0 },
      ],
      emptyDays: 3,
    });
  });

  it('asks when only the settings differ', () => {
    const p = plan(
      [
        slot(FB, 5, 'Same'),
        slot(FB, 6, 'Same', { content: post('Same', { postType: 'image' }) }),
      ],
      FB_SYNC,
    );
    expect(p.conflict).not.toBeNull();
  });

  it('uses the chosen post on every day', () => {
    const p = planned([slot(FB, 5, 'One'), slot(FB, 6, 'Two')], FB_SYNC, {
      choice: { source: { date: '2026-10-06', channelId: FB } },
    });
    expect(p.edits).toEqual([{ id: '1-5', content: post('Two') }]);
    expect(p.inserts.map((s) => s.content.caption)).toEqual([
      'Two',
      'Two',
      'Two',
    ]);
    expect(p.own).toEqual([]);
  });

  it('keeps the written days when asked, as their own', () => {
    const p = planned([slot(FB, 5, 'One'), slot(FB, 6, 'Two')], FB_SYNC, {
      choice: {
        source: { date: '2026-10-06', channelId: FB },
        keepWritten: true,
      },
    });
    expect(p.edits).toEqual([]);
    expect(p.own).toEqual(['1-5']);
    expect(p.inserts).toHaveLength(3);
  });

  it('still asks when the chosen day has no post', () => {
    const p = plan(
      [slot(FB, 5, 'One'), slot(FB, 6, 'Two'), slot(FB, 7, '')],
      FB_SYNC,
      { choice: { source: { date: '2026-10-07', channelId: FB } } },
    );
    expect(p.conflict).not.toBeNull();
  });

  it('never rewrites a post that is out, and adds none to a day that passed', () => {
    const p = planned(
      [
        slot(FB, 5, 'Went out', { slotStatus: 'published' }),
        slot(FB, 7, 'Next'),
      ],
      FB_SYNC,
      { now: new Date('2026-10-06T12:00:00Z') },
    );
    expect(p.edits).toEqual([]);
    expect(p.inserts.map((s) => s.date)).toEqual(['2026-10-08', '2026-10-09']);
  });

  it('leaves a channel that was synced already as it is', () => {
    const p = planned(
      [
        slot(FB, 5, 'A'),
        slot(FB, 6, 'B', { syncOwn: true }),
        slot(IG, 5, 'Mine'),
      ],
      { mode: 'channels', channelIds: [FB, IG] },
      { current: FB_SYNC },
    );
    expect(p.edits).toEqual([]);
    expect(p.shared).toEqual([]);
    expect(new Set(p.inserts.map((s) => s.channelId))).toEqual(new Set([IG]));
  });

  it('forgets own days when the channel leaves the sync', () => {
    const p = planned([slot(FB, 6, 'B', { syncOwn: true })], SYNC_OFF, {
      current: FB_SYNC,
    });
    expect(p).toMatchObject({ edits: [], inserts: [], shared: ['1-6'] });
  });
});

describe('planSync: whole campaign', () => {
  it('shares caption and media, and each channel keeps its own settings', () => {
    const story = post('', {
      postType: 'story',
      platformSpecific: { instagram: { a: 1 } },
    });
    const media = [{ id: 'm', filename: 'a.png', kind: 'image' as const }];
    const p = planned(
      [
        slot(FB, 5, 'Hello', { content: post('Hello', { media }) }),
        slot(IG, 5, '', { content: story }),
      ],
      ALL,
    );
    const want = { ...story, caption: 'Hello', media };
    expect(p.edits).toEqual([{ id: '2-5', content: want }]);
    const ig = p.inserts.filter((s) => s.channelId === IG);
    expect(ig).toHaveLength(4);
    expect(ig[0].content).toEqual(want);
    expect(p.inserts.find((s) => s.channelId === FB)?.content.postType).toBe(
      'text',
    );
  });

  it('asks once for the whole campaign when channels say different things', () => {
    const p = plan([slot(FB, 5, 'One'), slot(IG, 5, 'Two')], ALL);
    expect(p.conflict?.channelId).toBeNull();
    expect(p.conflict?.written).toHaveLength(2);
  });

  it('does not ask when only settings differ, and keeps them', () => {
    const p = planned(
      [
        slot(FB, 5, 'Same'),
        slot(FB, 6, 'Same', { content: post('Same', { postType: 'image' }) }),
      ],
      ALL,
    );
    expect(p.edits).toEqual([]);
  });
});

describe('siblingEdits', () => {
  const edit = (
    sync: CampaignSyncJson,
    slots: SyncSlot[],
    next: ChannelDayContentJson,
    openStatuses = ['pending'],
  ) =>
    siblingEdits({ sync, slot: slots[0], next, slots, openStatuses }).map(
      (e) => [e.slot.id, e.content.caption, e.content.postType],
    );

  it('reaches the same channel only', () => {
    expect(
      edit(
        FB_SYNC,
        [slot(FB, 5, 'A'), slot(FB, 6, 'A'), slot(IG, 5, 'A')],
        post('B'),
      ),
    ).toEqual([['1-6', 'B', 'text']]);
  });

  it('skips own days and posts that are out', () => {
    expect(
      edit(
        FB_SYNC,
        [
          slot(FB, 5, 'A'),
          slot(FB, 6, 'Own', { syncOwn: true }),
          slot(FB, 7, 'A', { slotStatus: 'published' }),
          slot(FB, 8, 'A'),
        ],
        post('B'),
      ),
    ).toEqual([['1-8', 'B', 'text']]);
  });

  it('an own day changes no other day', () => {
    expect(
      edit(
        FB_SYNC,
        [slot(FB, 5, 'A', { syncOwn: true }), slot(FB, 6, 'A')],
        post('B'),
      ),
    ).toEqual([]);
  });

  it('whole campaign: a format change stays on its channel', () => {
    expect(
      edit(
        ALL,
        [slot(FB, 5, 'A'), slot(FB, 6, 'A'), slot(IG, 5, 'A')],
        post('B', { postType: 'image' }),
      ),
    ).toEqual([
      ['1-6', 'B', 'image'],
      ['2-5', 'B', 'text'],
    ]);
  });

  it('does nothing when nothing changed, or with sync off', () => {
    const slots = [slot(FB, 5, 'A'), slot(FB, 6, 'Other')];
    expect(edit(FB_SYNC, slots, post('A'))).toEqual([]);
    expect(edit(SYNC_OFF, slots, post('B'))).toEqual([]);
  });
});

describe('days added later', () => {
  it('gives a new day the synced post, not an own or old one', () => {
    const slots = [
      slot(FB, 5, 'Old', { slotStatus: 'published' }),
      slot(FB, 6, 'Own', { syncOwn: true }),
      slot(FB, 7, 'Now'),
    ];
    expect(syncedContent(FB_SYNC, slots, FB)?.caption).toBe('Now');
    expect(
      missingSlots({
        sync: FB_SYNC,
        schedule,
        slots,
        dates: ['2026-10-07', '2026-10-08'],
        now: NOW,
      }),
    ).toEqual([{ date: '2026-10-08', channelId: FB, content: post('Now') }]);
  });

  it('says how a slot stands to the sync', () => {
    expect(slotSyncState(FB_SYNC, slot(FB, 5, ''))).toBe('shared');
    expect(slotSyncState(FB_SYNC, slot(FB, 5, '', { syncOwn: true }))).toBe(
      'own',
    );
    expect(slotSyncState(FB_SYNC, slot(IG, 5, ''))).toBeUndefined();
  });
});
