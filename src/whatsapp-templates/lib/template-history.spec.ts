import type { UserRef } from '../types/template-api.types';
import { historyOf, type TemplateEvent } from './template-history';

const TZ = 'America/New_York';
// 3:00 PM in New York.
const NOW = new Date('2026-12-15T20:00:00Z');
const SARA = 'u-sara';
const users = new Map<string, UserRef>([
  [SARA, { id: SARA, name: 'Sara Ahmed', avatarUrl: null }],
]);

type HistoryRow = Parameters<typeof historyOf>[0];
const row = (over: Partial<HistoryRow> = {}): HistoryRow => ({
  status: 'APPROVED',
  lastEditedAt: null,
  lastEditedByUserId: null,
  updatedAt: new Date('2026-12-12T21:14:00Z'),
  ...over,
});

const ev = (
  type: TemplateEvent['type'],
  at: string,
  over: Partial<TemplateEvent> = {},
): TemplateEvent => ({
  type,
  fromStatus: null,
  toStatus: null,
  data: {},
  actorUserId: null,
  createdAt: new Date(at),
  ...over,
});

const moved = (
  from: string,
  to: string,
  at: string,
  data: TemplateEvent['data'] = {},
) => ev('status_changed', at, { fromStatus: from, toStatus: to, data });

const rows = (items: ReturnType<typeof historyOf>) =>
  items.map((h) => [h.glyph, h.label, h.detail]);

// E1 "active" timeline (build.js TL.active), times in New York.
const ACTIVE_EVENTS: TemplateEvent[] = [
  ev('draft_created', '2026-11-30T15:00:00Z', { actorUserId: SARA }),
  ev('submitted', '2026-12-01T14:32:00Z', { actorUserId: SARA }),
  // Our submit's own move into review: "Submitted" already says it.
  moved('SUBMITTING', 'PENDING', '2026-12-01T14:32:30Z'),
  moved('PENDING', 'APPROVED', '2026-12-01T14:40:00Z', {
    category: 'MARKETING',
    requestedCategory: 'MARKETING',
  }),
  ev('edited', '2026-12-12T21:02:00Z', {
    actorUserId: SARA,
    data: { countsTowardQuota: true },
  }),
  moved('APPROVED', 'PENDING', '2026-12-12T21:02:20Z'),
  ev('test_sent', '2026-12-12T21:10:00Z', { actorUserId: SARA }),
  moved('PENDING', 'APPROVED', '2026-12-12T21:14:00Z', {
    category: 'MARKETING',
    requestedCategory: 'MARKETING',
  }),
];

describe('historyOf', () => {
  it('matches E1 active timeline', () =>
    expect(rows(historyOf(row(), ACTIVE_EVENTS, users, TZ, NOW))).toEqual([
      ['active', 'Approved again', 'Dec 12, 4:14 PM · 12 min in review'],
      ['in_review', 'Edited and submitted', 'Dec 12, 4:02 PM · Sara Ahmed'],
      ['active', 'Approved', 'Dec 1, 9:40 AM · 8 min in review'],
      ['in_review', 'Submitted', 'Dec 1, 9:32 AM · Sara Ahmed'],
      ['draft', 'Draft started', 'Nov 30'],
    ]));

  it('is newest first whatever order the events come in', () => {
    const shuffled = [...ACTIVE_EVENTS].reverse();
    expect(rows(historyOf(row(), shuffled, users, TZ, NOW))).toEqual(
      rows(historyOf(row(), ACTIVE_EVENTS, users, TZ, NOW)),
    );
  });

  it('each item carries its type, ISO time and actor', () => {
    const [top, edited] = historyOf(row(), ACTIVE_EVENTS, users, TZ, NOW);
    expect(top).toMatchObject({
      type: 'status_changed',
      at: '2026-12-12T21:14:00.000Z',
      actor: null,
    });
    expect(edited).toMatchObject({
      type: 'edited',
      actor: { id: SARA, name: 'Sara Ahmed', avatarUrl: null },
    });
  });

  it('recategorised approval', () =>
    expect(
      rows(
        historyOf(
          row(),
          [
            ev('submitted', '2026-12-10T15:00:00Z', { actorUserId: SARA }),
            moved('PENDING', 'APPROVED', '2026-12-10T15:09:00Z', {
              category: 'MARKETING',
              requestedCategory: 'UTILITY',
            }),
          ],
          users,
          TZ,
          NOW,
        ),
      )[0],
    ).toEqual([
      'active',
      'Approved as Marketing',
      'Dec 10 · you chose Utility',
    ]));

  it('rejected: the reason label with a lower-case first letter', () =>
    expect(
      rows(
        historyOf(
          row({ status: 'REJECTED' }),
          [
            moved('PENDING', 'REJECTED', '2026-12-12T18:10:00Z', {
              reason: 'INVALID_FORMAT',
            }),
          ],
          users,
          TZ,
          NOW,
        ),
      ),
    ).toEqual([
      [
        'rejected',
        'Rejected: formatting or variables are invalid',
        'Dec 12, 1:10 PM',
      ],
    ]));

  it('paused today', () =>
    expect(
      rows(
        historyOf(
          row({ status: 'PAUSED' }),
          [
            moved('APPROVED', 'PAUSED', '2026-12-15T18:20:00Z', {
              pauseReason: 'FIRST_PAUSE',
            }),
          ],
          users,
          TZ,
          NOW,
        ),
      ),
    ).toEqual([
      ['paused', 'Paused for 3 hours', 'Today, 1:20 PM · quality low'],
    ]));

  it('a second pause is 6 hours; a rate-limiting pause is plain "Paused"', () => {
    const out = rows(
      historyOf(
        row({ status: 'PAUSED' }),
        [
          moved('APPROVED', 'PAUSED', '2026-12-14T18:20:00Z', {
            pauseReason: 'SECOND_PAUSE',
          }),
          moved('PAUSED', 'APPROVED', '2026-12-15T00:20:00Z'),
          moved('APPROVED', 'PAUSED', '2026-12-15T18:20:00Z', {
            pauseReason: 'RATE_LIMITING_PAUSE',
          }),
        ],
        users,
        TZ,
        NOW,
      ),
    );
    expect(out[0]).toEqual(['paused', 'Paused', 'Today, 1:20 PM']);
    // An un-pause is not a review: no "min in review".
    expect(out[1]).toEqual(['active', 'Approved', 'Dec 14, 7:20 PM']);
    expect(out[2]).toEqual([
      'paused',
      'Paused for 6 hours',
      'Dec 14, 1:20 PM · quality low',
    ]);
  });

  it('disabled, quality and category moves', () =>
    expect(
      rows(
        historyOf(
          row({ status: 'DISABLED' }),
          [
            ev('quality_changed', '2026-12-11T15:00:00Z', {
              data: { previousQuality: 'GREEN', newQuality: 'YELLOW' },
            }),
            ev('quality_changed', '2026-12-12T15:00:00Z', {
              data: { previousQuality: 'YELLOW', newQuality: 'GREEN' },
            }),
            ev('category_changed', '2026-12-13T15:00:00Z', {
              data: { previousCategory: 'UTILITY', newCategory: 'MARKETING' },
            }),
            moved('PAUSED', 'DISABLED', '2026-12-14T15:00:00Z'),
          ],
          users,
          TZ,
          NOW,
        ),
      ),
    ).toEqual([
      ['disabled', 'Disabled', 'Dec 14, 10:00 AM'],
      ['warn', 'Meta moved it to Marketing', 'Dec 13 · was Utility'],
      ['active', 'Quality rose to High', 'Dec 12'],
      ['active', 'Quality dropped to Medium', 'Dec 11'],
    ]));

  it('draft rows get Draft saved on top', () => {
    const out = historyOf(
      row({
        status: 'DRAFT',
        lastEditedAt: new Date('2026-12-15T19:58:00Z'),
        lastEditedByUserId: SARA,
      }),
      [ev('draft_created', '2026-12-15T14:00:00Z', { actorUserId: SARA })],
      users,
      TZ,
      NOW,
    );
    expect(rows(out)).toEqual([
      ['draft', 'Draft saved', '2 min ago · Sara Ahmed'],
      ['draft', 'Draft started', 'Today'],
    ]);
    expect(out[0]).toMatchObject({
      type: 'draft_saved',
      at: '2026-12-15T19:58:00.000Z',
      actor: { id: SARA },
    });
  });

  it('a submitted row gets no Draft saved', () => {
    const out = historyOf(
      row({
        status: 'PENDING',
        lastEditedAt: new Date('2026-12-15T19:58:00Z'),
      }),
      [],
      users,
      TZ,
      NOW,
    );
    expect(out).toEqual([]);
  });

  it('test_sent never shows', () => {
    const out = historyOf(
      row(),
      [
        ev('test_sent', '2026-12-12T21:10:00Z', { actorUserId: SARA }),
        ev('test_sent', '2026-12-13T21:10:00Z', { actorUserId: SARA }),
      ],
      users,
      TZ,
      NOW,
    );
    expect(out).toEqual([]);
  });

  it('an unknown actor drops the name, never throws', () =>
    expect(
      rows(
        historyOf(
          row(),
          [ev('submitted', '2026-12-01T14:32:00Z', { actorUserId: 'gone' })],
          users,
          TZ,
          NOW,
        ),
      ),
    ).toEqual([['in_review', 'Submitted', 'Dec 1, 9:32 AM']]));
});
