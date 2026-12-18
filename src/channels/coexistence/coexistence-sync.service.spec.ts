/* eslint-disable @typescript-eslint/require-await -- in-memory fakes of async repository and service methods */
import { UnrecoverableError } from 'bullmq';
import { MetaGraphError, metaNetworkError } from '../services/meta-graph';
import type { ChannelService } from '../services/channel.service';
import type { WhatsAppService } from '../services/whatsapp.service';
import type { CoexistenceStateRepository } from './coexistence-state.repository';
import {
  CoexistenceRetryError,
  CoexistenceSyncService,
} from './coexistence-sync.service';
import {
  COEXISTENCE_CLAIM_STALE_MS,
  initialCoexistenceState,
  type CoexistenceState,
  type SyncStep,
  type SyncStepError,
} from './coexistence.types';

// Nothing here may reach Meta: both fetches are stubbed and counted.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));

const ONBOARDED_AT = new Date('2026-12-17T10:00:00.000Z');
const HOUR = 3_600_000;
const MINUTE = 60_000;
const at = (ms: number) => new Date(ONBOARDED_AT.getTime() + ms);

const CHANNEL_ID = 7;
const WORKSPACE_ID = 'ws-1';
const PNID = '104000000000001';
const DATA = { channelId: CHANNEL_ID, workspaceId: WORKSPACE_ID };

type Outcome = {
  status: 'requested' | 'pending' | 'failed' | 'expired';
  requestId?: string | null;
  error?: SyncStepError | null;
  claimedAt?: Date;
};

/**
 * The repository's contract in memory, with the same guards as the SQL in
 * coexistence-state.repository.ts (claim: pending or stale `calling`; finish:
 * moves from pending, or from `calling` on this claim when a token is given).
 */
class FakeRepository {
  state: CoexistenceState | null;
  /** Steps another worker holds: their claim is never won. */
  readonly heldElsewhere = new Set<SyncStep>();

  constructor(state: CoexistenceState | null) {
    this.state = state;
  }

  async read(channelId: number) {
    if (channelId !== CHANNEL_ID || !this.state) return null;
    return {
      workspaceId: WORKSPACE_ID,
      platformAccountId: PNID,
      state: structuredClone(this.state),
    };
  }

  async claimStep(channelId: number, step: SyncStep, now: Date) {
    const cur = this.step(channelId, step);
    if (!cur || this.heldElsewhere.has(step)) return false;
    const stale =
      cur.claimedAt === null ||
      Date.parse(cur.claimedAt) < now.getTime() - COEXISTENCE_CLAIM_STALE_MS;
    if (cur.status !== 'pending' && !(cur.status === 'calling' && stale)) {
      return false;
    }
    cur.status = 'calling';
    cur.claimedAt = now.toISOString();
    return true;
  }

  async finishStep(channelId: number, step: SyncStep, outcome: Outcome) {
    const cur = this.step(channelId, step);
    if (!cur) return;
    const token = outcome.claimedAt?.toISOString() ?? null;
    const owns = token === null || cur.claimedAt === token;
    const moves =
      cur.status === 'pending' || (cur.status === 'calling' && owns);
    if (outcome.requestId !== undefined && (owns || moves)) {
      cur.requestId = outcome.requestId;
    }
    if (!moves) return;
    cur.status = outcome.status;
    if (outcome.error !== undefined) cur.error = outcome.error;
    if (outcome.status === 'pending' || outcome.status === 'failed') {
      cur.attempts += 1;
    }
  }

  step(channelId: number, step: SyncStep) {
    if (channelId !== CHANNEL_ID || !this.state) return null;
    return this.state[step] as {
      status: string;
      requestId: string | null;
      attempts: number;
      claimedAt: string | null;
      error: SyncStepError | null;
    };
  }
}

function graphError(httpStatus: number, code: number | null) {
  return new MetaGraphError({
    httpStatus,
    code,
    subcode: null,
    type: null,
    message: `graph ${httpStatus}/${code}`,
    userTitle: null,
    userMessage: null,
    fbtraceId: null,
  });
}

function setup(state: CoexistenceState | null = null) {
  const repo = new FakeRepository(
    state ?? initialCoexistenceState(ONBOARDED_AT),
  );
  const requestSmbAppData = jest.fn(
    async (_token: string, _pnid: string, syncType: string) => ({
      requestId: `req-${syncType}`,
    }),
  );
  const getAccessToken = jest.fn(async () => 'tok');
  const service = new CoexistenceSyncService(
    repo as unknown as CoexistenceStateRepository,
    { requestSmbAppData } as unknown as WhatsAppService,
    { getAccessToken } as unknown as ChannelService,
  );
  return { repo, service, requestSmbAppData, getAccessToken };
}

const syncTypes = (fn: jest.Mock): string[] =>
  fn.mock.calls.map((c: string[]) => c[2]);

beforeEach(() => {
  mockUndiciCalls.n = 0;
  jest
    .spyOn(global, 'fetch' as any)
    .mockRejectedValue(new Error('fetch is stubbed in this spec'));
});
afterEach(() => {
  expect(global.fetch).not.toHaveBeenCalled();
  expect(mockUndiciCalls.n).toBe(0);
  jest.restoreAllMocks();
});

describe('CoexistenceSyncService.run', () => {
  const NOW = at(5 * MINUTE);

  it('requests contacts then history, once each, and stores the request ids', async () => {
    const { service, repo, requestSmbAppData, getAccessToken } = setup();

    const result = await service.run(DATA, {
      isFinalAttempt: false,
      now: NOW,
    });

    expect(result).toEqual({ stateSync: 'requested', history: 'requested' });
    expect(syncTypes(requestSmbAppData)).toEqual([
      'smb_app_state_sync',
      'history',
    ]);
    expect(requestSmbAppData).toHaveBeenCalledWith(
      'tok',
      PNID,
      expect.any(String),
    );
    expect(getAccessToken).toHaveBeenCalledWith(CHANNEL_ID, WORKSPACE_ID);
    expect(repo.state?.stateSync.requestId).toBe('req-smb_app_state_sync');
    expect(repo.state?.history.requestId).toBe('req-history');
  });

  it('makes no Graph call, and fetches no token, on a second run', async () => {
    const { service, requestSmbAppData, getAccessToken } = setup();
    await service.run(DATA, { isFinalAttempt: false, now: NOW });
    requestSmbAppData.mockClear();
    getAccessToken.mockClear();

    const again = await service.run(DATA, {
      isFinalAttempt: false,
      now: at(10 * MINUTE),
    });

    expect(again).toEqual({ stateSync: 'requested', history: 'requested' });
    expect(requestSmbAppData).not.toHaveBeenCalled();
    expect(getAccessToken).not.toHaveBeenCalled();
  });

  it('returns null for a channel with no coexistence state', async () => {
    const { service, requestSmbAppData } = setup();
    const out = await service.run(
      { channelId: 999, workspaceId: WORKSPACE_ID },
      { isFinalAttempt: false, now: NOW },
    );
    expect(out).toBeNull();
    expect(requestSmbAppData).not.toHaveBeenCalled();
  });

  describe('a transient failure', () => {
    it.each([
      ['a 503', graphError(503, null)],
      ['a network error', metaNetworkError('timeout')],
      ['a throttling code', graphError(400, 130429)],
    ])(
      'on contacts (%s) goes back to pending and retries, history untouched',
      async (_label, err) => {
        const { service, repo, requestSmbAppData } = setup();
        requestSmbAppData.mockRejectedValueOnce(err);

        await expect(
          service.run(DATA, { isFinalAttempt: false, now: NOW }),
        ).rejects.toBeInstanceOf(CoexistenceRetryError);

        expect(syncTypes(requestSmbAppData)).toEqual(['smb_app_state_sync']);
        expect(repo.state?.stateSync.status).toBe('pending');
        expect(repo.state?.stateSync.attempts).toBe(1);
        expect(repo.state?.stateSync.error?.message).toBe(err.message);
        expect(repo.state?.history.status).toBe('pending');

        requestSmbAppData.mockClear();
        const next = await service.run(DATA, {
          isFinalAttempt: false,
          now: at(10 * MINUTE),
        });
        expect(next).toEqual({ stateSync: 'requested', history: 'requested' });
        expect(syncTypes(requestSmbAppData)).toEqual([
          'smb_app_state_sync',
          'history',
        ]);
      },
    );

    it('on history leaves contacts requested and history pending for the retry', async () => {
      const { service, repo, requestSmbAppData } = setup();
      requestSmbAppData
        .mockResolvedValueOnce({ requestId: 'req-c' })
        .mockRejectedValueOnce(graphError(500, null));

      await expect(
        service.run(DATA, { isFinalAttempt: false, now: NOW }),
      ).rejects.toBeInstanceOf(CoexistenceRetryError);

      expect(repo.state?.stateSync.status).toBe('requested');
      expect(repo.state?.history.status).toBe('pending');
      expect(repo.state?.history.attempts).toBe(1);

      requestSmbAppData.mockClear();
      await service.run(DATA, { isFinalAttempt: false, now: at(10 * MINUTE) });
      // Contacts are not asked a second time.
      expect(syncTypes(requestSmbAppData)).toEqual(['history']);
    });

    it('on the final attempt is recorded as failed, with no throw', async () => {
      const { service, repo, requestSmbAppData } = setup();
      requestSmbAppData.mockImplementation(async (_t, _p, syncType) => {
        if (syncType === 'history') throw graphError(503, null);
        return { requestId: 'req-c' };
      });

      const result = await service.run(DATA, {
        isFinalAttempt: true,
        now: NOW,
      });

      expect(result).toEqual({ stateSync: 'requested', history: 'failed' });
      expect(repo.state?.history.error).toEqual({
        code: null,
        message: 'graph 503/null',
      });
    });
  });

  describe('a permanent failure', () => {
    it('on contacts (code 100) is recorded as failed and history is still asked', async () => {
      const { service, repo, requestSmbAppData } = setup();
      requestSmbAppData.mockImplementation(async (_t, _p, syncType) => {
        if (syncType === 'smb_app_state_sync') throw graphError(400, 100);
        return { requestId: 'req-h' };
      });

      const result = await service.run(DATA, {
        isFinalAttempt: false,
        now: NOW,
      });

      expect(result).toEqual({ stateSync: 'failed', history: 'requested' });
      expect(repo.state?.stateSync.error).toEqual({
        code: 100,
        message: 'graph 400/100',
      });
      expect(repo.state?.stateSync.attempts).toBe(1);
      expect(syncTypes(requestSmbAppData)).toEqual([
        'smb_app_state_sync',
        'history',
      ]);
    });

    it('is not retried, and a later run does not call the failed step again', async () => {
      const { service, requestSmbAppData } = setup();
      requestSmbAppData.mockRejectedValue(graphError(400, 100));
      await service.run(DATA, { isFinalAttempt: false, now: NOW });
      requestSmbAppData.mockClear();

      const again = await service.run(DATA, {
        isFinalAttempt: false,
        now: at(10 * MINUTE),
      });

      expect(again).toEqual({ stateSync: 'failed', history: 'failed' });
      expect(requestSmbAppData).not.toHaveBeenCalled();
    });

    it('a plain Error is not transient: failed with no code', async () => {
      const { service, repo, requestSmbAppData } = setup();
      requestSmbAppData.mockRejectedValue(new Error('boom'));

      const result = await service.run(DATA, {
        isFinalAttempt: false,
        now: NOW,
      });

      expect(result).toEqual({ stateSync: 'failed', history: 'failed' });
      expect(repo.state?.stateSync.error).toEqual({
        code: null,
        message: 'boom',
      });
    });
  });

  describe('the 24 h window', () => {
    it('stops 10 minutes early: 23 h 51 min makes no call and expires both steps', async () => {
      const { service, repo, requestSmbAppData } = setup();

      await expect(
        service.run(DATA, {
          isFinalAttempt: false,
          now: at(23 * HOUR + 51 * MINUTE),
        }),
      ).rejects.toBeInstanceOf(UnrecoverableError);

      expect(requestSmbAppData).not.toHaveBeenCalled();
      expect(repo.state?.stateSync.status).toBe('expired');
      expect(repo.state?.history.status).toBe('expired');
    });

    it('still calls at 23 h 49 min', async () => {
      const { service, requestSmbAppData } = setup();
      await service.run(DATA, {
        isFinalAttempt: false,
        now: at(23 * HOUR + 49 * MINUTE),
      });
      expect(requestSmbAppData).toHaveBeenCalledTimes(2);
    });

    it('expires a stale or fresh `calling` step, but leaves a finished one alone', async () => {
      const state = initialCoexistenceState(ONBOARDED_AT);
      state.stateSync.status = 'calling';
      state.stateSync.claimedAt = at(1 * MINUTE).toISOString();
      state.history.status = 'importing';
      const { service, repo, requestSmbAppData } = setup(state);

      await expect(
        service.run(DATA, { isFinalAttempt: false, now: at(24 * HOUR) }),
      ).rejects.toBeInstanceOf(UnrecoverableError);

      expect(requestSmbAppData).not.toHaveBeenCalled();
      expect(repo.state?.stateSync.status).toBe('expired');
      expect(repo.state?.history.status).toBe('importing');
    });
  });

  describe('a step that is already settled', () => {
    it.each([
      'requested',
      'importing',
      'complete',
      'declined',
      'failed',
      'expired',
    ])('is never called when it is %s', async (status) => {
      const state = initialCoexistenceState(ONBOARDED_AT);
      (state.stateSync as { status: string }).status = status;
      (state.history as { status: string }).status = status;
      const { service, requestSmbAppData, getAccessToken } = setup(state);

      await service.run(DATA, { isFinalAttempt: false, now: NOW });

      expect(requestSmbAppData).not.toHaveBeenCalled();
      expect(getAccessToken).not.toHaveBeenCalled();
    });

    const freshCalling = () => {
      const state = initialCoexistenceState(ONBOARDED_AT);
      state.stateSync.status = 'calling';
      state.stateSync.claimedAt = at(4 * MINUTE).toISOString();
      return setup(state);
    };

    it('retries the job when contacts sit on a fresh claim, with no Graph call', async () => {
      const { service, repo, requestSmbAppData, getAccessToken } =
        freshCalling();

      await expect(
        service.run(DATA, { isFinalAttempt: false, now: NOW }),
      ).rejects.toBeInstanceOf(CoexistenceRetryError);

      // History is not asked before contacts, and the claim is left alone.
      expect(requestSmbAppData).not.toHaveBeenCalled();
      expect(getAccessToken).not.toHaveBeenCalled();
      expect(repo.state?.stateSync.status).toBe('calling');
      expect(repo.state?.history.status).toBe('pending');
    });

    it('on the final attempt skips the held step without throwing and still asks history', async () => {
      const { service, requestSmbAppData } = freshCalling();

      const result = await service.run(DATA, {
        isFinalAttempt: true,
        now: NOW,
      });

      expect(syncTypes(requestSmbAppData)).toEqual(['history']);
      expect(result).toEqual({ stateSync: 'calling', history: 'requested' });
    });

    it('retries when history alone sits on a fresh claim', async () => {
      const state = initialCoexistenceState(ONBOARDED_AT);
      state.stateSync.status = 'requested';
      state.history.status = 'calling';
      state.history.claimedAt = at(4 * MINUTE).toISOString();
      const { service, requestSmbAppData } = setup(state);

      await expect(
        service.run(DATA, { isFinalAttempt: false, now: NOW }),
      ).rejects.toBeInstanceOf(CoexistenceRetryError);
      expect(requestSmbAppData).not.toHaveBeenCalled();
    });

    it('after the backoff, a crashed worker\u2019s claim is taken over and called once', async () => {
      const { service, repo, requestSmbAppData } = freshCalling();
      await expect(
        service.run(DATA, { isFinalAttempt: false, now: NOW }),
      ).rejects.toBeInstanceOf(CoexistenceRetryError);

      const later = at(4 * MINUTE + COEXISTENCE_CLAIM_STALE_MS + 1);
      const result = await service.run(DATA, {
        isFinalAttempt: false,
        now: later,
      });

      expect(syncTypes(requestSmbAppData)).toEqual([
        'smb_app_state_sync',
        'history',
      ]);
      expect(result).toEqual({ stateSync: 'requested', history: 'requested' });
      expect(repo.state?.stateSync.requestId).toBe('req-smb_app_state_sync');
    });

    it('after the backoff, a call that did finish is not made again', async () => {
      const { service, repo, requestSmbAppData } = freshCalling();
      await expect(
        service.run(DATA, { isFinalAttempt: false, now: NOW }),
      ).rejects.toBeInstanceOf(CoexistenceRetryError);
      // The "crashed" worker had in fact finished its call.
      repo.state!.stateSync.status = 'requested';

      await service.run(DATA, { isFinalAttempt: false, now: at(10 * MINUTE) });

      expect(syncTypes(requestSmbAppData)).toEqual(['history']);
    });

    it('takes over a `calling` step whose claim went stale', async () => {
      const state = initialCoexistenceState(ONBOARDED_AT);
      state.stateSync.status = 'calling';
      state.stateSync.claimedAt = at(
        5 * MINUTE - COEXISTENCE_CLAIM_STALE_MS - 1,
      ).toISOString();
      const { service, requestSmbAppData } = setup(state);

      await service.run(DATA, { isFinalAttempt: false, now: NOW });

      expect(syncTypes(requestSmbAppData)).toEqual([
        'smb_app_state_sync',
        'history',
      ]);
    });
  });

  describe('a claim that is not won', () => {
    it('retries the job on a non-final attempt, making no call', async () => {
      const { service, repo, requestSmbAppData } = setup();
      repo.heldElsewhere.add('stateSync');

      await expect(
        service.run(DATA, { isFinalAttempt: false, now: NOW }),
      ).rejects.toBeInstanceOf(CoexistenceRetryError);

      expect(requestSmbAppData).not.toHaveBeenCalled();
    });

    it('on the final attempt makes no call for that step and goes on', async () => {
      const { service, repo, requestSmbAppData } = setup();
      repo.heldElsewhere.add('stateSync');

      const result = await service.run(DATA, {
        isFinalAttempt: true,
        now: NOW,
      });

      expect(syncTypes(requestSmbAppData)).toEqual(['history']);
      expect(result).toEqual({ stateSync: 'pending', history: 'requested' });
    });
  });

  describe('a worker whose claim was taken over', () => {
    it('changes nothing when its call finishes, so the live worker keeps the step', async () => {
      const { service, repo, requestSmbAppData } = setup();
      requestSmbAppData.mockImplementation(async (_t, _p, syncType) => {
        if (syncType === 'smb_app_state_sync') {
          // While this call hangs, another worker reclaims the step.
          const cur = repo.step(CHANNEL_ID, 'stateSync')!;
          cur.claimedAt = at(30 * MINUTE).toISOString();
          throw graphError(503, null);
        }
        return { requestId: 'req-h' };
      });

      await expect(
        service.run(DATA, { isFinalAttempt: false, now: NOW }),
      ).rejects.toBeInstanceOf(CoexistenceRetryError);

      // Not flipped back to pending (which would let a third worker call).
      expect(repo.state?.stateSync.status).toBe('calling');
      expect(repo.state?.stateSync.claimedAt).toBe(
        at(30 * MINUTE).toISOString(),
      );
      expect(repo.state?.stateSync.attempts).toBe(0);
    });

    it('does not overwrite the live worker\u2019s request id after a successful call', async () => {
      const { service, repo, requestSmbAppData } = setup();
      requestSmbAppData.mockImplementation(async (_t, _p, syncType) => {
        if (syncType === 'smb_app_state_sync') {
          const cur = repo.step(CHANNEL_ID, 'stateSync')!;
          cur.claimedAt = at(30 * MINUTE).toISOString();
        }
        return { requestId: 'req-stale' };
      });

      await service.run(DATA, { isFinalAttempt: false, now: NOW });

      expect(repo.state?.stateSync.status).toBe('calling');
      expect(repo.state?.stateSync.requestId).toBeNull();
    });
  });
});
