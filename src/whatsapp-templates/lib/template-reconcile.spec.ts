import type { MappedMetaTemplate } from '../../channels/services/whatsapp-template.util';
import {
  reconcileWaba,
  shouldSyncWaba,
  SUBMITTING_REVERT_MS,
  SYNC_MIN_INTERVAL_MS,
} from './template-reconcile';

// Pure functions: no db, no HTTP. Both fetches are stubbed anyway so a stray
// import that tries fails loudly instead of calling out.
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () =>
    Promise.reject(new Error('undici fetch is stubbed in this spec')),
}));
const originalFetch = global.fetch;
beforeAll(() => {
  global.fetch = jest
    .fn()
    .mockRejectedValue(new Error('fetch is stubbed in this spec')) as never;
});
afterAll(() => {
  global.fetch = originalFetch;
});

const now = new Date('2026-12-15T12:00:00Z');

function meta(
  id: string,
  name = `t_${id}`,
  language = 'en_US',
  status = 'APPROVED',
): MappedMetaTemplate {
  return {
    metaTemplateId: id,
    name,
    language,
    category: 'UTILITY',
    status,
    subCategory: null,
    parameterFormat: 'POSITIONAL',
    components: [],
    qualityScore: null,
    qualityAt: null,
    rejectedReason: null,
    ttlSeconds: null,
    previousCategory: null,
  };
}

function existingRow(
  id: string,
  metaTemplateId: string,
  over: Partial<{
    firstApprovedAt: Date | null;
    name: string;
    language: string;
  }> = {},
) {
  return {
    id,
    metaTemplateId,
    firstApprovedAt: null,
    name: `t_${metaTemplateId}`,
    language: 'en_US',
    ...over,
  };
}

const ago = (ms: number) => new Date(now.getTime() - ms);

describe('reconcileWaba', () => {
  it('inserts templates Meta has and we do not', () => {
    const r = reconcileWaba({
      existing: [],
      submitting: [],
      incoming: [meta('1'), meta('2')],
      now,
    });
    expect(r.toInsert.map((x) => x.metaTemplateId)).toEqual(['1', '2']);
    expect(r.toUpdate).toEqual([]);
    expect(r.toAdopt).toEqual([]);
    expect(r.toDelete).toEqual([]);
    expect(r.toRevert).toEqual([]);
  });

  it('adopts a SUBMITTING row instead of inserting', () => {
    const r = reconcileWaba({
      existing: [],
      submitting: [
        { id: 's1', name: 'weekend_box', language: 'en_US', submittedAt: now },
      ],
      incoming: [meta('9', 'weekend_box', 'en_US', 'PENDING')],
      now,
    });
    expect(r.toAdopt).toEqual([
      { id: 's1', row: expect.objectContaining({ metaTemplateId: '9' }) },
    ]);
    expect(r.toInsert).toEqual([]);
    expect(r.toRevert).toEqual([]);
  });

  it('adopts only on the same language', () => {
    const r = reconcileWaba({
      existing: [],
      submitting: [
        { id: 's1', name: 'weekend_box', language: 'ar', submittedAt: now },
      ],
      incoming: [meta('9', 'weekend_box', 'en_US', 'PENDING')],
      now,
    });
    expect(r.toAdopt).toEqual([]);
    expect(r.toInsert.map((x) => x.metaTemplateId)).toEqual(['9']);
  });

  it('reverts a SUBMITTING row after 10 minutes with no match, not before', () => {
    const run = (submittedAt: Date | null) =>
      reconcileWaba({
        existing: [],
        submitting: [
          { id: 's1', name: 'weekend_box', language: 'en_US', submittedAt },
        ],
        incoming: [],
        now,
      }).toRevert;

    expect(run(ago(SUBMITTING_REVERT_MS - 1000))).toEqual([]);
    expect(run(ago(SUBMITTING_REVERT_MS))).toEqual(['s1']);
    expect(SUBMITTING_REVERT_MS).toBe(10 * 60_000);
    // A SUBMITTING row with no submit time cannot be waited on.
    expect(run(null)).toEqual(['s1']);
  });

  it('never reverts an adopted SUBMITTING row, however old', () => {
    const r = reconcileWaba({
      existing: [],
      submitting: [
        {
          id: 's1',
          name: 'weekend_box',
          language: 'en_US',
          submittedAt: ago(SUBMITTING_REVERT_MS * 3),
        },
      ],
      incoming: [meta('9', 'weekend_box', 'en_US', 'PENDING')],
      now,
    });
    expect(r.toAdopt.map((a) => a.id)).toEqual(['s1']);
    expect(r.toRevert).toEqual([]);
  });

  it('deletes a vanished row and locks it only if it was ever approved', () => {
    const r = reconcileWaba({
      existing: [
        existingRow('r1', '1', { firstApprovedAt: ago(60_000) }),
        existingRow('r2', '2'),
      ],
      submitting: [],
      incoming: [],
      now,
    });
    expect(r.toDelete).toEqual([
      { id: 'r1', lock: true, name: 't_1', language: 'en_US' },
      { id: 'r2', lock: false, name: 't_2', language: 'en_US' },
    ]);
  });

  it('updates by meta id even when the name changed', () => {
    const r = reconcileWaba({
      existing: [existingRow('r1', '1', { name: 'old_name' })],
      submitting: [],
      incoming: [meta('1', 'new_name')],
      now,
    });
    expect(r.toUpdate).toEqual([
      { id: 'r1', row: expect.objectContaining({ name: 'new_name' }) },
    ]);
    expect(r.toInsert).toEqual([]);
    expect(r.toDelete).toEqual([]);
  });

  it('a meta id match wins over a SUBMITTING row of the same name', () => {
    const r = reconcileWaba({
      existing: [existingRow('r1', '1', { name: 'weekend_box' })],
      submitting: [
        { id: 's1', name: 'weekend_box', language: 'en_US', submittedAt: now },
      ],
      incoming: [meta('1', 'weekend_box')],
      now,
    });
    expect(r.toUpdate.map((u) => u.id)).toEqual(['r1']);
    expect(r.toAdopt).toEqual([]);
  });

  it('an empty Meta list deletes every Meta row and never a local one', () => {
    // Local rows reach reconcile only as `submitting` (the sync query keeps
    // DRAFT rows and meta-id-less rows out of `existing`; see the sync spec).
    const r = reconcileWaba({
      existing: [existingRow('r1', '1'), existingRow('r2', '2')],
      submitting: [
        { id: 's1', name: 'weekend_box', language: 'en_US', submittedAt: now },
      ],
      incoming: [],
      now,
    });
    expect(r.toDelete.map((d) => d.id)).toEqual(['r1', 'r2']);
    expect(r.toDelete.map((d) => d.id)).not.toContain('s1');
    expect(r.toRevert).toEqual([]);
  });

  it('a row Meta repeats across pages is handled once', () => {
    const r = reconcileWaba({
      existing: [],
      submitting: [],
      incoming: [meta('1'), meta('1')],
      now,
    });
    expect(r.toInsert).toHaveLength(1);
  });

  it('handles every operation at once', () => {
    const r = reconcileWaba({
      existing: [existingRow('r1', '1'), existingRow('gone', '99')],
      submitting: [
        { id: 's1', name: 'weekend_box', language: 'en_US', submittedAt: now },
        {
          id: 's2',
          name: 'stale_box',
          language: 'en_US',
          submittedAt: ago(SUBMITTING_REVERT_MS + 1),
        },
      ],
      incoming: [meta('1'), meta('2'), meta('3', 'weekend_box')],
      now,
    });
    expect(r.toUpdate.map((x) => x.id)).toEqual(['r1']);
    expect(r.toAdopt.map((x) => x.id)).toEqual(['s1']);
    expect(r.toInsert.map((x) => x.metaTemplateId)).toEqual(['2']);
    expect(r.toDelete.map((x) => x.id)).toEqual(['gone']);
    expect(r.toRevert).toEqual(['s2']);
  });
});

describe('shouldSyncWaba', () => {
  it('syncs a WABA that has never synced', () => {
    expect(shouldSyncWaba(null, now)).toBe(true);
    expect(
      shouldSyncWaba({ lastSyncedAt: null, lastSyncError: null }, now),
    ).toBe(true);
  });

  it('skips a WABA synced moments ago', () => {
    expect(
      shouldSyncWaba({ lastSyncedAt: ago(30_000), lastSyncError: null }, now),
    ).toBe(false);
  });

  it('syncs again at exactly the 5-minute boundary', () => {
    expect(SYNC_MIN_INTERVAL_MS).toBe(5 * 60_000);
    expect(
      shouldSyncWaba(
        { lastSyncedAt: ago(SYNC_MIN_INTERVAL_MS), lastSyncError: null },
        now,
      ),
    ).toBe(true);
    expect(
      shouldSyncWaba(
        { lastSyncedAt: ago(SYNC_MIN_INTERVAL_MS - 1), lastSyncError: null },
        now,
      ),
    ).toBe(false);
  });

  it('a recent failure throttles too, even after an old success', () => {
    expect(
      shouldSyncWaba(
        {
          lastSyncedAt: ago(60 * 60_000),
          lastSyncError: { at: ago(60_000).toISOString() },
        },
        now,
      ),
    ).toBe(false);
    expect(
      shouldSyncWaba(
        {
          lastSyncedAt: null,
          lastSyncError: { at: ago(SYNC_MIN_INTERVAL_MS).toISOString() },
        },
        now,
      ),
    ).toBe(true);
  });

  it('force overrides a fresh sync and a fresh failure', () => {
    expect(
      shouldSyncWaba(
        {
          lastSyncedAt: ago(1000),
          lastSyncError: { at: ago(1000).toISOString() },
        },
        now,
        true,
      ),
    ).toBe(true);
  });

  it('an unreadable failure time does not block a sync', () => {
    expect(
      shouldSyncWaba(
        { lastSyncedAt: null, lastSyncError: { at: 'not a date' } },
        now,
      ),
    ).toBe(true);
  });
});
