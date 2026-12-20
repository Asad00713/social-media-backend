import { Logger } from '@nestjs/common';
import type { DbType } from '../../drizzle/db';
import { insertKnownPeople, tryLockContacts } from './contacts.queries';
import {
  KnownPeopleSyncService,
  SYNC_MEMORY_MAX,
} from './known-people-sync.service';
import { KNOWN_SYNC_EVERY_MS } from './lib/contact-rules';

// The queries are the mock: this spec is about when the sync runs, not its SQL.
jest.mock('./contacts.queries', () => ({
  tryLockContacts: jest.fn(),
  insertKnownPeople: jest.fn(),
}));

const lock = tryLockContacts as jest.Mock;
const insert = insertKnownPeople as jest.Mock;

const TX = { tx: true };

function build() {
  const db = {
    transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) => fn(TX)),
  };
  const svc = new KnownPeopleSyncService(db as unknown as DbType);
  let t = 1_000_000;
  svc.now = () => t;
  return {
    svc,
    db,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

let errorSpy: jest.SpyInstance;
beforeEach(() => {
  lock.mockReset().mockResolvedValue(true);
  insert.mockReset().mockResolvedValue(2);
  errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
});
afterEach(() => jest.restoreAllMocks());

describe('KnownPeopleSyncService.syncIfDue', () => {
  it('runs once, skips within 10 minutes, runs again after 600,001 ms', async () => {
    const { svc, advance } = build();
    await svc.syncIfDue('ws-1');
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert).toHaveBeenCalledWith(TX, 'ws-1');

    advance(KNOWN_SYNC_EVERY_MS);
    await svc.syncIfDue('ws-1');
    expect(insert).toHaveBeenCalledTimes(1);

    advance(1);
    await svc.syncIfDue('ws-1');
    expect(insert).toHaveBeenCalledTimes(2);
  });

  it('keeps a separate clock per workspace', async () => {
    const { svc } = build();
    await svc.syncIfDue('ws-1');
    await svc.syncIfDue('ws-2');
    await svc.syncIfDue('ws-1');
    expect(insert.mock.calls.map((c: unknown[]) => c[1])).toEqual([
      'ws-1',
      'ws-2',
    ]);
  });

  it('a busy lock (syncNow gives null) is not marked as run, so the next call runs again', async () => {
    const { svc } = build();
    lock.mockResolvedValueOnce(false);

    await svc.syncIfDue('ws-1');
    expect(lock).toHaveBeenCalledTimes(1);
    expect(insert).not.toHaveBeenCalled();

    // Free now, and no time has passed: it must still run, and only then is it marked.
    await svc.syncIfDue('ws-1');
    expect(lock).toHaveBeenCalledTimes(2);
    expect(insert).toHaveBeenCalledTimes(1);
    await svc.syncIfDue('ws-1');
    expect(lock).toHaveBeenCalledTimes(2);
  });

  it('syncNow gives null when the lock is busy, without inserting', async () => {
    const { svc } = build();
    lock.mockResolvedValueOnce(false);
    expect(await svc.syncNow('ws-1')).toBeNull();
    expect(insert).not.toHaveBeenCalled();
  });

  it('a thrown error is logged with the workspace id only and swallowed, and it backs off like a run', async () => {
    const { svc, advance } = build();
    const secret = new Error('duplicate key (+923001234567) Ali Khan');
    insert.mockRejectedValueOnce(secret);

    await expect(svc.syncIfDue('ws-1')).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const args = errorSpy.mock.calls[0] as unknown[];
    const line = String(args[0]);
    expect(line).toContain('ws-1');
    expect(line).not.toContain('923001234567');
    expect(line).not.toContain('Ali Khan');
    expect(args).toHaveLength(1);

    // Marked as run: a second call inside 10 minutes does not run, one after does.
    await svc.syncIfDue('ws-1');
    expect(insert).toHaveBeenCalledTimes(1);
    advance(KNOWN_SYNC_EVERY_MS + 1);
    await svc.syncIfDue('ws-1');
    expect(insert).toHaveBeenCalledTimes(2);
  });

  it('syncNow reports the rows inserted', async () => {
    const { svc } = build();
    insert.mockResolvedValueOnce(7);
    expect(await svc.syncNow('ws-1')).toBe(7);
  });

  it('remembers at most 5,000 workspaces, forgetting the oldest run first', async () => {
    const { svc } = build();
    for (let i = 0; i <= SYNC_MEMORY_MAX; i++) {
      await svc.syncIfDue(`ws-${i}`);
    }
    expect(insert).toHaveBeenCalledTimes(SYNC_MEMORY_MAX + 1);

    // The newest is still remembered; the oldest was forgotten and runs again.
    await svc.syncIfDue(`ws-${SYNC_MEMORY_MAX}`);
    expect(insert).toHaveBeenCalledTimes(SYNC_MEMORY_MAX + 1);
    await svc.syncIfDue('ws-0');
    expect(insert).toHaveBeenCalledTimes(SYNC_MEMORY_MAX + 2);
  });
});
