import type { WhatsAppMessageTemplate } from '../../drizzle/schema/whatsapp-templates.schema';
import {
  impliesApproved,
  isLockingStatus,
  planStatusUpdate,
  resolveRejectionReason,
} from './template-transitions';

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

const at = new Date('2026-12-15T12:00:00Z');
const HOUR = 60 * 60 * 1000;
const RI = { reason: 'The footer has a variable.', recommendation: null };

type Row = Pick<
  WhatsAppMessageTemplate,
  'status' | 'category' | 'requestedCategory' | 'firstApprovedAt'
>;

function row(status: string, over: Partial<Row> = {}): Row {
  return {
    status: status as Row['status'],
    category: 'UTILITY',
    requestedCategory: 'UTILITY',
    firstApprovedAt: null,
    ...over,
  };
}

describe('planStatusUpdate', () => {
  it('first APPROVED sets firstApprovedAt and asks to notify', () =>
    expect(
      planStatusUpdate(row('PENDING'), { status: 'APPROVED', at }),
    ).toMatchObject({
      patch: { status: 'APPROVED', firstApprovedAt: at },
      notify: 'APPROVED',
      event: {
        type: 'status_changed',
        fromStatus: 'PENDING',
        toStatus: 'APPROVED',
        actorUserId: null,
      },
      lock: false,
    }));

  it('a later APPROVED keeps the first approval time', () => {
    const first = new Date('2026-01-01T00:00:00Z');
    const plan = planStatusUpdate(row('PAUSED', { firstApprovedAt: first }), {
      status: 'APPROVED',
      at,
    });
    expect(plan.patch).not.toHaveProperty('firstApprovedAt');
  });

  it('the same status again: no event, no notification, fields still patched', () =>
    expect(
      planStatusUpdate(row('REJECTED'), {
        status: 'REJECTED',
        rejectionInfo: RI,
        at,
      }),
    ).toMatchObject({
      event: null,
      notify: null,
      patch: { rejectionInfo: RI },
    }));

  it('reads the status case-insensitively', () => {
    const plan = planStatusUpdate(row('APPROVED'), { status: 'approved', at });
    expect(plan.patch.status).toBe('APPROVED');
    expect(plan.event).toBeNull();
  });

  it('patches the category, metaUpdatedAt and updatedAt', () => {
    expect(
      planStatusUpdate(row('PENDING'), {
        status: 'APPROVED',
        category: 'marketing',
        at,
      }).patch,
    ).toMatchObject({
      category: 'MARKETING',
      metaUpdatedAt: at,
      updatedAt: at,
    });
  });

  it('the event carries the reason, pause, category and requested category', () => {
    const plan = planStatusUpdate(
      row('APPROVED', { requestedCategory: 'UTILITY' }),
      {
        status: 'PAUSED',
        category: 'MARKETING',
        pauseReason: 'FIRST_PAUSE',
        at,
      },
    );
    expect(plan.event?.data).toEqual({
      pauseReason: 'FIRST_PAUSE',
      category: 'MARKETING',
      requestedCategory: 'UTILITY',
    });
  });

  it('FIRST_PAUSE → paused 3 h, SECOND_PAUSE → 6 h, RATE_LIMITING → no end', () => {
    const pause = (
      pauseReason: 'FIRST_PAUSE' | 'SECOND_PAUSE' | 'RATE_LIMITING_PAUSE',
    ) =>
      planStatusUpdate(row('APPROVED'), { status: 'PAUSED', pauseReason, at })
        .patch;

    expect(pause('FIRST_PAUSE')).toMatchObject({
      pauseReason: 'FIRST_PAUSE',
      pausedUntil: new Date(at.getTime() + 3 * HOUR),
    });
    expect(pause('SECOND_PAUSE')).toMatchObject({
      pauseReason: 'SECOND_PAUSE',
      pausedUntil: new Date(at.getTime() + 6 * HOUR),
    });
    expect(pause('RATE_LIMITING_PAUSE')).toMatchObject({
      pauseReason: 'RATE_LIMITING_PAUSE',
      pausedUntil: null,
    });
  });

  it('PAUSED without a pause reason (sync) leaves the stored pause fields', () => {
    const plan = planStatusUpdate(row('PAUSED'), { status: 'PAUSED', at });
    expect(plan.patch).not.toHaveProperty('pauseReason');
    expect(plan.patch).not.toHaveProperty('pausedUntil');
  });

  it('PAUSED notifies once, on the change', () => {
    expect(
      planStatusUpdate(row('APPROVED'), { status: 'PAUSED', at }).notify,
    ).toBe('PAUSED');
    expect(
      planStatusUpdate(row('PAUSED'), { status: 'PAUSED', at }).notify,
    ).toBeNull();
  });

  it('leaving PAUSED clears pause fields', () => {
    expect(
      planStatusUpdate(row('PAUSED'), { status: 'APPROVED', at }).patch,
    ).toMatchObject({ pausedUntil: null, pauseReason: null });
  });

  it('DISABLED takes Meta’s disable date, else the moment it changed', () => {
    const date = new Date('2026-12-14T00:00:00Z');
    expect(
      planStatusUpdate(row('PAUSED'), {
        status: 'DISABLED',
        disableDate: date,
        at,
      }),
    ).toMatchObject({ patch: { disabledAt: date }, notify: 'DISABLED' });
    expect(
      planStatusUpdate(row('PAUSED'), { status: 'DISABLED', at }).patch
        .disabledAt,
    ).toBe(at);
    // A repeated DISABLED with no date keeps the stored one.
    expect(
      planStatusUpdate(row('DISABLED'), { status: 'DISABLED', at }).patch,
    ).not.toHaveProperty('disabledAt');
  });

  it('REJECTED notifies; IN_APPEAL and PENDING do not', () => {
    expect(
      planStatusUpdate(row('PENDING'), { status: 'REJECTED', at }).notify,
    ).toBe('REJECTED');
    expect(
      planStatusUpdate(row('REJECTED'), { status: 'IN_APPEAL', at }).notify,
    ).toBeNull();
    expect(
      planStatusUpdate(row('SUBMITTING'), { status: 'PENDING', at }).notify,
    ).toBeNull();
  });

  it('a SUBMITTING row approved at once notifies; a local DRAFT never does', () => {
    expect(
      planStatusUpdate(row('SUBMITTING'), { status: 'APPROVED', at }).notify,
    ).toBe('APPROVED');
    expect(
      planStatusUpdate(row('DRAFT'), { status: 'APPROVED', at }).notify,
    ).toBeNull();
  });

  it('DELETED after approval locks', () => {
    const approved = row('APPROVED', { firstApprovedAt: at });
    expect(planStatusUpdate(approved, { status: 'DELETED', at }).lock).toBe(
      true,
    );
    expect(
      planStatusUpdate(approved, { status: 'PENDING_DELETION', at }).lock,
    ).toBe(true);
    expect(
      planStatusUpdate(row('REJECTED'), { status: 'DELETED', at }).lock,
    ).toBe(false);
    expect(planStatusUpdate(approved, { status: 'PAUSED', at }).lock).toBe(
      false,
    );
  });

  it('a repeated DELETED update does not lock again', () => {
    const deleted = row('DELETED', { firstApprovedAt: at });
    expect(planStatusUpdate(deleted, { status: 'DELETED', at }).lock).toBe(
      false,
    );
    const pending = row('PENDING_DELETION', { firstApprovedAt: at });
    expect(
      planStatusUpdate(pending, { status: 'pending_deletion', at }).lock,
    ).toBe(false);
  });

  it('isLockingStatus and impliesApproved read any casing', () => {
    expect(isLockingStatus('deleted')).toBe(true);
    expect(isLockingStatus('PENDING_DELETION')).toBe(true);
    expect(isLockingStatus('APPROVED')).toBe(false);
    for (const s of [
      'APPROVED',
      'paused',
      'DISABLED',
      'REINSTATED',
      'UNARCHIVED',
      'DELETED',
      'PENDING_DELETION',
    ]) {
      expect(impliesApproved(s)).toBe(true);
    }
    for (const s of ['PENDING', 'REJECTED', 'IN_APPEAL', 'SUBMITTING']) {
      expect(impliesApproved(s)).toBe(false);
    }
  });

  it('NONE reason clears rejectionReason; omitted reason leaves it', () => {
    expect(
      planStatusUpdate(row('REJECTED'), {
        status: 'APPROVED',
        reason: 'NONE',
        at,
      }).patch.rejectionReason,
    ).toBeNull();
    expect(
      planStatusUpdate(row('REJECTED'), {
        status: 'APPROVED',
        reason: null,
        at,
      }).patch.rejectionReason,
    ).toBeNull();
    expect(
      planStatusUpdate(row('PENDING'), {
        status: 'REJECTED',
        reason: 'INVALID_FORMAT',
        at,
      }).patch.rejectionReason,
    ).toBe('INVALID_FORMAT');
    expect(
      planStatusUpdate(row('REJECTED'), { status: 'APPROVED', at }).patch,
    ).not.toHaveProperty('rejectionReason');
  });
});

describe('resolveRejectionReason', () => {
  it('undefined → undefined, null and NONE → null, a reason → itself', () => {
    expect(resolveRejectionReason(undefined)).toBeUndefined();
    expect(resolveRejectionReason(null)).toBeNull();
    expect(resolveRejectionReason('NONE')).toBeNull();
    expect(resolveRejectionReason('SCAM')).toBe('SCAM');
  });
});
