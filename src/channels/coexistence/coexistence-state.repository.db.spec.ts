import type { PoolClient } from 'pg';
import {
  describeInboxDb,
  seedChannel,
  seedWorkspace,
  withInboxDb,
} from '../../inbox/testing/inbox-db';
import type { DbType } from '../../planner/testing/rollback-db';
import {
  COEXISTENCE_CLAIM_STALE_MS,
  initialCoexistenceState,
  type CoexistenceState,
} from './coexistence.types';
import { CoexistenceStateRepository } from './coexistence-state.repository';

const ONBOARDED = new Date('2026-12-17T10:00:00Z');
const NOW = new Date('2026-12-17T10:30:00Z');

interface Fixture {
  repo: CoexistenceStateRepository;
  channelId: number;
  workspaceId: string;
  client: PoolClient;
}

async function setup(
  db: DbType,
  client: PoolClient,
  metadata: Record<string, unknown> = {
    wabaId: 'w1',
    coexistence: initialCoexistenceState(ONBOARDED),
  },
): Promise<Fixture> {
  const { workspaceId } = await seedWorkspace(client);
  const channelId = await seedChannel(client, workspaceId, 'whatsapp');
  await client.query(
    `UPDATE social_media_channels SET metadata = $2::jsonb WHERE id = $1`,
    [channelId, JSON.stringify(metadata)],
  );
  return {
    repo: new CoexistenceStateRepository(db),
    channelId,
    workspaceId,
    client,
  };
}

interface StoredMetadata {
  wabaId?: string;
  coexistence: CoexistenceState;
}

async function metadataOf(f: Fixture): Promise<StoredMetadata> {
  const r = await f.client.query<{ metadata: StoredMetadata }>(
    `SELECT metadata FROM social_media_channels WHERE id = $1`,
    [f.channelId],
  );
  return r.rows[0].metadata;
}

async function stored(f: Fixture): Promise<CoexistenceState> {
  return (await metadataOf(f)).coexistence;
}

const ago = (ms: number) => new Date(NOW.getTime() - ms);

describeInboxDb('CoexistenceStateRepository', () => {
  it('reads the workspace, the platform account id and the state', () =>
    withInboxDb(async (db, client) => {
      const f = await setup(db, client);
      const row = await f.repo.read(f.channelId);
      expect(row?.workspaceId).toBe(f.workspaceId);
      expect(row?.platformAccountId).toMatch(/^acct-/);
      expect(row?.state).toEqual(initialCoexistenceState(ONBOARDED));
    }));

  it('reads null for a missing channel and for one without coexistence', () =>
    withInboxDb(async (db, client) => {
      const plain = await setup(db, client, { wabaId: 'w1' });
      expect(await plain.repo.read(plain.channelId)).toBeNull();
      expect(await plain.repo.read(999_999_999)).toBeNull();
    }));

  describe('claimStep', () => {
    it('lets exactly one caller claim a pending step, and never a requested one', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        expect(await f.repo.claimStep(f.channelId, 'history', NOW)).toBe(true);
        expect(await f.repo.claimStep(f.channelId, 'history', NOW)).toBe(false);

        await f.repo.finishStep(f.channelId, 'history', {
          status: 'requested',
          requestId: 'r1',
        });
        expect(await f.repo.claimStep(f.channelId, 'history', NOW)).toBe(false);
        expect((await stored(f)).history).toMatchObject({
          status: 'requested',
          requestId: 'r1',
        });
      }));

    it('lets only one of 10 concurrent claims win', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        const won = await Promise.all(
          Array.from({ length: 10 }, () =>
            f.repo.claimStep(f.channelId, 'stateSync', NOW),
          ),
        );
        expect(won.filter(Boolean)).toHaveLength(1);
      }));

    it('stores the claim time and leaves the other step claimable', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        await f.repo.claimStep(f.channelId, 'history', NOW);
        const s = await stored(f);
        expect(s.history).toMatchObject({
          status: 'calling',
          claimedAt: NOW.toISOString(),
        });
        expect(s.stateSync.status).toBe('pending');
        expect(await f.repo.claimStep(f.channelId, 'stateSync', NOW)).toBe(
          true,
        );
      }));

    it('reclaims a calling claim older than 5 minutes, not one 4 minutes old', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        await f.repo.claimStep(
          f.channelId,
          'history',
          ago(COEXISTENCE_CLAIM_STALE_MS - 60_000),
        );
        expect(await f.repo.claimStep(f.channelId, 'history', NOW)).toBe(false);

        await f.client.query(
          `UPDATE social_media_channels
              SET metadata = jsonb_set(metadata, '{coexistence,history,claimedAt}', to_jsonb($2::text))
            WHERE id = $1`,
          [f.channelId, ago(COEXISTENCE_CLAIM_STALE_MS + 60_000).toISOString()],
        );
        expect(await f.repo.claimStep(f.channelId, 'history', NOW)).toBe(true);
        expect((await stored(f)).history.claimedAt).toBe(NOW.toISOString());
      }));

    it('never claims a channel without coexistence', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client, { wabaId: 'w1' });
        expect(await f.repo.claimStep(f.channelId, 'history', NOW)).toBe(false);
        expect(await metadataOf(f)).toEqual({ wabaId: 'w1' });
      }));
  });

  describe('finishStep', () => {
    it('counts an attempt on pending and failed, with the error, but not on requested', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        await f.repo.claimStep(f.channelId, 'stateSync', NOW);
        await f.repo.finishStep(f.channelId, 'stateSync', {
          status: 'pending',
          error: { code: 131000, message: 'try again' },
        });
        expect((await stored(f)).stateSync).toMatchObject({
          status: 'pending',
          attempts: 1,
          error: { code: 131000, message: 'try again' },
        });

        await f.repo.claimStep(f.channelId, 'stateSync', NOW);
        await f.repo.finishStep(f.channelId, 'stateSync', {
          status: 'failed',
          error: { code: null, message: 'bad' },
        });
        expect((await stored(f)).stateSync).toMatchObject({
          status: 'failed',
          attempts: 2,
        });

        // A new claim needs `pending` again, so a failed step stays failed.
        expect(await f.repo.claimStep(f.channelId, 'stateSync', NOW)).toBe(
          false,
        );
      }));

    it('clears the error when told to, and keeps it when not told', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        await f.repo.claimStep(f.channelId, 'stateSync', NOW);
        await f.repo.finishStep(f.channelId, 'stateSync', {
          status: 'pending',
          error: { code: 1, message: 'x' },
        });
        await f.repo.claimStep(f.channelId, 'stateSync', NOW);
        await f.repo.finishStep(f.channelId, 'stateSync', {
          status: 'requested',
          requestId: 'r9',
        });
        expect((await stored(f)).stateSync).toMatchObject({
          status: 'requested',
          requestId: 'r9',
          attempts: 1,
          error: { code: 1, message: 'x' },
        });

        const g = await setup(db, client);
        await g.repo.claimStep(g.channelId, 'stateSync', NOW);
        await g.repo.finishStep(g.channelId, 'stateSync', {
          status: 'requested',
          requestId: 'r1',
          error: null,
        });
        expect((await stored(g)).stateSync.error).toBeNull();
      }));

    it('keeps the status a history chunk already set, but still writes the request id', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        await f.repo.claimStep(f.channelId, 'history', NOW);
        await f.repo.recordHistoryProgress(f.channelId, {
          phase: 0,
          progress: 40,
        });
        await f.repo.finishStep(f.channelId, 'history', {
          status: 'requested',
          requestId: 'r2',
        });
        expect((await stored(f)).history).toMatchObject({
          status: 'importing',
          requestId: 'r2',
          progress: 40,
        });
      }));

    it('does not let a late failure undo a declined history, nor write the late error', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        await f.repo.claimStep(f.channelId, 'history', NOW);
        await f.repo.markHistoryDeclined(f.channelId);
        await f.repo.finishStep(f.channelId, 'history', {
          status: 'failed',
          error: { code: 1, message: 'late' },
        });
        expect((await stored(f)).history).toMatchObject({
          status: 'declined',
          error: null,
        });
      }));
  });

  describe('finishStep with the claim that made the call', () => {
    const T0 = new Date('2026-12-17T10:00:00Z');
    const T6 = new Date('2026-12-17T10:06:00Z');

    it('does nothing for a worker whose claim was taken over', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        expect(await f.repo.claimStep(f.channelId, 'stateSync', T0)).toBe(true);
        expect(await f.repo.claimStep(f.channelId, 'stateSync', T6)).toBe(true);

        await f.repo.finishStep(f.channelId, 'stateSync', {
          status: 'pending',
          claimedAt: T0,
          error: { code: 1, message: 'late' },
        });
        expect((await stored(f)).stateSync).toMatchObject({
          status: 'calling',
          claimedAt: T6.toISOString(),
          attempts: 0,
          error: null,
        });
        // A third worker cannot claim while the live call is in flight.
        expect(
          await f.repo.claimStep(
            f.channelId,
            'stateSync',
            new Date(T6.getTime() + 60_000),
          ),
        ).toBe(false);
      }));

    it('finishes for the worker that holds the stored claim', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        await f.repo.claimStep(f.channelId, 'stateSync', T0);
        await f.repo.claimStep(f.channelId, 'stateSync', T6);
        await f.repo.finishStep(f.channelId, 'stateSync', {
          status: 'requested',
          requestId: 'r9',
          claimedAt: T6,
        });
        expect((await stored(f)).stateSync).toMatchObject({
          status: 'requested',
          requestId: 'r9',
        });
      }));

    it('leaves the live worker request id alone for a stale worker', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        await f.repo.claimStep(f.channelId, 'stateSync', T0);
        await f.repo.claimStep(f.channelId, 'stateSync', T6);
        await f.repo.finishStep(f.channelId, 'stateSync', {
          status: 'requested',
          requestId: 'r9',
          claimedAt: T6,
        });
        await f.repo.finishStep(f.channelId, 'stateSync', {
          status: 'requested',
          requestId: 'rX',
          claimedAt: T0,
        });
        expect((await stored(f)).stateSync.requestId).toBe('r9');

        const g = await setup(db, client);
        await g.repo.claimStep(g.channelId, 'stateSync', T0);
        await g.repo.claimStep(g.channelId, 'stateSync', T6);
        await g.repo.finishStep(g.channelId, 'stateSync', {
          status: 'requested',
          requestId: 'rX',
          claimedAt: T0,
        });
        expect((await stored(g)).stateSync).toMatchObject({
          status: 'calling',
          requestId: null,
        });
      }));

    it('still records the request id when a chunk beat the call, and finishes a pending step with no match', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        await f.repo.claimStep(f.channelId, 'history', T0);
        await f.repo.recordHistoryProgress(f.channelId, {
          phase: 0,
          progress: 10,
        });
        await f.repo.finishStep(f.channelId, 'history', {
          status: 'requested',
          requestId: 'r2',
          claimedAt: T0,
        });
        expect((await stored(f)).history).toMatchObject({
          status: 'importing',
          requestId: 'r2',
        });

        // `expired` straight from `pending` needs no claim.
        const g = await setup(db, client);
        await g.repo.finishStep(g.channelId, 'stateSync', {
          status: 'expired',
          claimedAt: T0,
        });
        expect((await stored(g)).stateSync.status).toBe('expired');
      }));
  });

  describe('recordHistoryProgress', () => {
    it('only moves progress forward and ends complete at 100', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        await f.repo.recordHistoryProgress(f.channelId, {
          phase: 1,
          progress: 55,
        });
        await f.repo.recordHistoryProgress(f.channelId, {
          phase: 0,
          progress: 30,
        });
        expect((await stored(f)).history).toMatchObject({
          progress: 55,
          phase: 1,
          status: 'importing',
        });

        await f.repo.recordHistoryProgress(f.channelId, {
          phase: 2,
          progress: 100,
        });
        expect((await stored(f)).history).toMatchObject({
          progress: 100,
          phase: 2,
          status: 'complete',
        });

        await f.repo.markHistoryDeclined(f.channelId);
        await f.repo.recordHistoryError(f.channelId, {
          code: 1,
          message: 'x',
        });
        await f.repo.recordHistoryProgress(f.channelId, {
          phase: 0,
          progress: 10,
        });
        expect((await stored(f)).history).toMatchObject({
          progress: 100,
          status: 'complete',
        });
      }));

    it('never leaves declined', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        await f.repo.markHistoryDeclined(f.channelId);
        await f.repo.recordHistoryProgress(f.channelId, {
          phase: 0,
          progress: 20,
        });
        expect((await stored(f)).history).toMatchObject({
          status: 'declined',
          progress: 20,
        });
      }));

    it('keeps the largest of 20 concurrent chunks', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        await Promise.all(
          Array.from({ length: 20 }, (_, i) =>
            f.repo.recordHistoryProgress(f.channelId, {
              phase: 0,
              progress: i + 1,
            }),
          ),
        );
        expect((await stored(f)).history).toMatchObject({
          progress: 20,
          status: 'importing',
        });
      }));
  });

  describe('markHistoryDeclined / recordHistoryError', () => {
    it('declines unless complete', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        await f.repo.markHistoryDeclined(f.channelId);
        expect((await stored(f)).history.status).toBe('declined');

        const g = await setup(db, client);
        await g.repo.recordHistoryProgress(g.channelId, {
          phase: 2,
          progress: 100,
        });
        await g.repo.markHistoryDeclined(g.channelId);
        expect((await stored(g)).history.status).toBe('complete');
      }));

    it('fails with the error unless complete or declined', () =>
      withInboxDb(async (db, client) => {
        const error = { code: 131000, message: 'boom' };
        const f = await setup(db, client);
        await f.repo.recordHistoryError(f.channelId, error);
        expect((await stored(f)).history).toMatchObject({
          status: 'failed',
          error,
        });

        const g = await setup(db, client);
        await g.repo.markHistoryDeclined(g.channelId);
        await g.repo.recordHistoryError(g.channelId, error);
        expect((await stored(g)).history).toMatchObject({
          status: 'declined',
          error: null,
        });
      }));
  });

  describe('recordDisconnection', () => {
    it('sets coexistence.disconnection and nothing else', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client);
        const d = {
          event: 'DISCONNECT',
          reason: 'user left',
          initiatedBy: 'business',
          at: '2026-12-17T12:00:00.000Z',
        };
        await f.repo.recordDisconnection(f.channelId, d);
        const s = await stored(f);
        expect(s.disconnection).toEqual(d);
        expect(s.stateSync).toEqual(
          initialCoexistenceState(ONBOARDED).stateSync,
        );
        expect(s.history).toEqual(initialCoexistenceState(ONBOARDED).history);
      }));

    it('writes nothing to a channel without coexistence', () =>
      withInboxDb(async (db, client) => {
        const f = await setup(db, client, { wabaId: 'w1' });
        await f.repo.recordDisconnection(f.channelId, {
          event: 'DISCONNECT',
          reason: null,
          initiatedBy: null,
          at: NOW.toISOString(),
        });
        expect(await metadataOf(f)).toEqual({ wabaId: 'w1' });
      }));
  });

  it('leaves metadata.wabaId and the other step untouched by every write', () =>
    withInboxDb(async (db, client) => {
      const f = await setup(db, client);
      const untouched = initialCoexistenceState(ONBOARDED).stateSync;
      await f.repo.claimStep(f.channelId, 'history', NOW);
      await f.repo.finishStep(f.channelId, 'history', {
        status: 'requested',
        requestId: 'r1',
      });
      await f.repo.recordHistoryProgress(f.channelId, {
        phase: 0,
        progress: 50,
      });
      await f.repo.recordHistoryError(f.channelId, { code: 1, message: 'x' });
      await f.repo.markHistoryDeclined(f.channelId);
      await f.repo.recordDisconnection(f.channelId, {
        event: 'DISCONNECT',
        reason: null,
        initiatedBy: null,
        at: NOW.toISOString(),
      });
      const m = await metadataOf(f);
      expect(m.wabaId).toBe('w1');
      expect(m.coexistence.stateSync).toEqual(untouched);
      expect(m.coexistence.onboardedAt).toBe(ONBOARDED.toISOString());
    }));
});
