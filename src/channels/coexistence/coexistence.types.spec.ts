import {
  COEXISTENCE_CLAIM_STALE_MS,
  COEXISTENCE_SYNC_SAFETY_MS,
  COEXISTENCE_SYNC_WINDOW_MS,
  HISTORY_DECLINED_CODE,
  coexistenceOf,
  initialCoexistenceState,
  syncDeadline,
} from './coexistence.types';

describe('coexistence types', () => {
  const onboardedAt = new Date('2026-12-17T10:00:00Z');

  it('starts both steps pending with nothing imported', () => {
    const s = initialCoexistenceState(onboardedAt);
    expect(s.onboardedAt).toBe('2026-12-17T10:00:00.000Z');
    expect(s.stateSync).toEqual({
      requestId: null,
      status: 'pending',
      attempts: 0,
      claimedAt: null,
      error: null,
    });
    expect(s.history).toEqual({
      requestId: null,
      status: 'pending',
      attempts: 0,
      claimedAt: null,
      error: null,
      progress: 0,
      phase: null,
    });
    expect(s.disconnection).toBeUndefined();
  });

  it('gives each step its own object', () => {
    const s = initialCoexistenceState(onboardedAt);
    expect(s.stateSync).not.toBe(s.history);
  });

  it('ends the sync window 10 minutes before Meta closes it', () => {
    expect(
      syncDeadline(initialCoexistenceState(onboardedAt)).toISOString(),
    ).toBe('2026-12-18T09:50:00.000Z');
  });

  it('pins the constants', () => {
    expect(COEXISTENCE_SYNC_WINDOW_MS).toBe(86_400_000);
    expect(COEXISTENCE_SYNC_SAFETY_MS).toBe(600_000);
    expect(COEXISTENCE_CLAIM_STALE_MS).toBe(300_000);
    expect(HISTORY_DECLINED_CODE).toBe(2593109);
  });

  describe('coexistenceOf', () => {
    it('is null without coexistence', () => {
      expect(coexistenceOf({})).toBeNull();
      expect(coexistenceOf({ wabaId: 'w1' })).toBeNull();
    });

    it('is null for anything that is not channel metadata', () => {
      expect(coexistenceOf(null)).toBeNull();
      expect(coexistenceOf(undefined)).toBeNull();
      expect(coexistenceOf('x')).toBeNull();
      expect(coexistenceOf([])).toBeNull();
      expect(coexistenceOf({ coexistence: 'yes' })).toBeNull();
      expect(coexistenceOf({ coexistence: {} })).toBeNull();
    });

    it('returns the state as stored', () => {
      const initial = initialCoexistenceState(onboardedAt);
      expect(coexistenceOf({ wabaId: 'w1', coexistence: initial })).toEqual(
        initial,
      );
    });
  });
});
