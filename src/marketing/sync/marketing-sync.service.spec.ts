/* eslint-disable @typescript-eslint/no-unsafe-assignment -- test doubles are loosely typed */
import { UnrecoverableError } from 'bullmq';
import {
  activeCalls,
  fakeRepo,
  fakeSender,
  syncRow,
} from '../testing/fake-sender';
import { buildPayload, hashPayload, optOutHash } from './marketing-payload';
import { MarketingSyncService } from './marketing-sync.service';

const UID = '11111111-1111-4111-8111-111111111111';

function setup(
  rows = [syncRow()],
  senderOpts: Parameters<typeof fakeSender>[0] = {},
) {
  const sender = fakeSender(senderOpts);
  const repo = fakeRepo(rows);
  const svc = new MarketingSyncService(sender.client, sender.setup, repo);
  return { svc, repo, ...sender };
}

describe('MarketingSyncService.syncUser', () => {
  it('upserts a new user with fields keyed by Sender name, the group, and no automation', async () => {
    const { svc, calls, repo } = setup();
    await expect(svc.syncUser(UID)).resolves.toBe('upserted');
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].path).toBe('/subscribers');
    expect(calls[0].body).toMatchObject({
      email: 'ada@example.com',
      firstname: 'Ada',
      lastname: 'Lovelace',
      groups: ['grp-schedura'],
      trigger_automation: false,
      fields: {
        '{{plan}}': 'pro',
        '{{is_paid}}': 'yes',
        '{{workspace_count}}': 1,
        '{{signup_date}}': '2026-03-04',
      },
    });
    expect(calls[0].body).not.toHaveProperty('subscriber_status');
    expect(repo.markSynced).toHaveBeenCalledWith(UID, {
      email: 'ada@example.com',
      hash: hashPayload(buildPayload(syncRow())),
      subscriberId: 'sub-1',
      clearResubscribe: false,
    });
  });

  it('unchanged hash -> no Sender call at all', async () => {
    const row = syncRow();
    const synced = syncRow({
      contactExists: true,
      contactEmail: row.email,
      contactStatus: 'synced',
      contactHash: hashPayload(buildPayload(row)),
    });
    const { svc, calls } = setup([synced]);
    await expect(svc.syncUser(UID)).resolves.toBe('none');
    expect(calls).toEqual([]);
  });

  it('an opted-out user with no contact is never created', async () => {
    const { svc, calls, repo } = setup([syncRow({ optedOut: true })]);
    await expect(svc.syncUser(UID)).resolves.toBe('none');
    expect(calls).toEqual([]);
    expect(repo.markSynced).not.toHaveBeenCalled();
  });

  it('an opted-out user with a contact gets one PATCH UNSUBSCRIBED', async () => {
    const { svc, calls, repo } = setup([
      syncRow({
        optedOut: true,
        contactExists: true,
        contactEmail: 'ada@example.com',
        contactStatus: 'synced',
        contactHash: 'old',
      }),
    ]);
    await expect(svc.syncUser(UID)).resolves.toBe('unsubscribed');
    expect(calls).toEqual([
      {
        method: 'PATCH',
        path: '/subscribers/ada@example.com',
        body: { subscriber_status: 'UNSUBSCRIBED', trigger_automation: false },
      },
    ]);
    expect(repo.markSynced).toHaveBeenCalledWith(
      UID,
      expect.objectContaining({ hash: optOutHash('ada@example.com') }),
    );
  });

  it('a deleted (anonymised) user is removed by the STORED email', async () => {
    const { svc, calls, repo } = setup([
      syncRow({
        email: `deleted+${UID}@deleted.invalid`,
        isDeleted: true,
        contactExists: true,
        contactEmail: 'ada@example.com',
        contactStatus: 'synced',
        contactHash: 'h',
      }),
    ]);
    await expect(svc.syncUser(UID)).resolves.toBe('removed');
    expect(calls).toEqual([
      {
        method: 'DELETE',
        path: '/subscribers',
        body: { subscribers: ['ada@example.com'] },
      },
    ]);
    expect(repo.markRemoved).toHaveBeenCalledWith(UID);
  });

  it('an email change deletes the old subscriber, then creates the new one', async () => {
    const { svc, calls, repo } = setup([
      syncRow({
        email: 'ada.new@example.com',
        contactExists: true,
        contactEmail: 'ada@example.com',
        contactStatus: 'synced',
        contactHash: 'h',
      }),
    ]);
    await svc.syncUser(UID);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'DELETE /subscribers',
      'POST /subscribers',
    ]);
    expect(calls[0].body).toEqual({ subscribers: ['ada@example.com'] });
    expect(calls[1].body).toMatchObject({ email: 'ada.new@example.com' });
    expect(repo.markSynced).toHaveBeenCalledWith(
      UID,
      expect.objectContaining({ email: 'ada.new@example.com' }),
    );
  });

  it('disabled mode: no Sender call, no DB write', async () => {
    const { svc, calls, repo } = setup([syncRow()], { token: null });
    await expect(svc.syncUser(UID)).resolves.toBe('disabled');
    expect(calls).toEqual([]);
    expect(repo.loadRows).not.toHaveBeenCalled();
  });

  it('a retryable failure records last_error and rethrows for BullMQ to retry', async () => {
    const { svc, repo } = setup([syncRow()], {
      respond: (c) =>
        c.method === 'POST'
          ? { status: 503, body: { message: 'down' } }
          : undefined,
    });
    const err = await svc.syncUser(UID).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(UnrecoverableError);
    expect(repo.markFailed).toHaveBeenCalledWith(UID, {
      email: 'ada@example.com',
      hash: hashPayload(buildPayload(syncRow())),
      error: expect.stringContaining('503'),
    });
  });

  it('a permanent failure (4xx) is unrecoverable, and the error holds no email', async () => {
    const { svc, repo } = setup([syncRow()], {
      respond: (c) =>
        c.method === 'POST'
          ? { status: 422, body: { message: 'ada@example.com is not valid' } }
          : undefined,
    });
    const err = await svc.syncUser(UID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnrecoverableError);
    const recorded = (repo.markFailed.mock.calls[0] as unknown[])[1] as {
      error: string;
    };
    expect(recorded.error).not.toContain('ada@example.com');
  });
});

/**
 * THE INVARIANT: our code sends `subscriber_status: ACTIVE` only from the
 * user's explicit re-opt-in. Every sync shape below runs through the real
 * SenderClient and the wire is inspected; only the row carrying the re-opt-in
 * flag (which only PUT /users/me/marketing-emails writes) may produce ACTIVE,
 * and it must produce exactly one.
 */
describe('INVARIANT: ACTIVE only from the user re-opt-in path', () => {
  const synced = (over = {}) => {
    const base = syncRow(over);
    return {
      ...base,
      contactExists: true,
      contactEmail: base.email,
      contactStatus: 'synced' as const,
      contactHash: 'stale',
      ...over,
    };
  };

  const NON_REOPTIN_ROWS = {
    'new user (backfill)': syncRow(),
    'changed fields': synced(),
    'email change': synced({
      email: 'new@example.com',
      contactEmail: 'ada@example.com',
    }),
    'opted out by the user': synced({ optedOut: true }),
    'opted out by Sender (reverse sync)': synced({ optedOut: true }),
    'opted-out email change': synced({
      optedOut: true,
      email: 'new@example.com',
      contactEmail: 'ada@example.com',
    }),
    'deleted user': synced({ isDeleted: true }),
    'suppressed user': synced({ suppressed: true }),
    'removed contact, eligible again': synced({ contactStatus: 'removed' }),
    'failed contact retry': synced({
      contactStatus: 'failed',
      contactAttempts: 2,
    }),
    'pending contact': synced({ contactStatus: 'pending' }),
  };

  it.each(Object.entries(NON_REOPTIN_ROWS))(
    '%s never sends ACTIVE',
    async (_label, row) => {
      const { svc, calls } = setup([row]);
      await svc.syncUser(UID).catch(() => undefined);
      expect(activeCalls(calls)).toEqual([]);
    },
  );

  it('the re-opt-in row sends exactly one ACTIVE, after the upsert, and clears the flag', async () => {
    const { svc, calls, repo } = setup([
      synced({ resubscribeRequested: true }),
    ]);
    await expect(svc.syncUser(UID)).resolves.toBe('reactivated');
    const active = activeCalls(calls);
    expect(active).toHaveLength(1);
    expect(active[0]).toEqual({
      method: 'PATCH',
      path: '/subscribers/ada@example.com',
      body: { subscriber_status: 'ACTIVE', trigger_automation: false },
    });
    expect(calls.map((c) => c.method)).toEqual(['POST', 'PATCH']);
    expect(repo.markSynced).toHaveBeenCalledWith(
      UID,
      expect.objectContaining({ clearResubscribe: true }),
    );
  });

  it('a re-opt-in for a user Sender never held creates them, then reactivates', async () => {
    const { svc, calls } = setup([
      syncRow({
        resubscribeRequested: true,
        contactExists: true,
        contactEmail: 'ada@example.com',
        contactStatus: 'pending',
      }),
    ]);
    await svc.syncUser(UID);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /subscribers',
      'PATCH /subscribers/ada@example.com',
    ]);
    expect(activeCalls(calls)).toHaveLength(1);
  });
});
