import { Logger } from '@nestjs/common';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  AVATAR_BACKFILL_FLAG,
  AvatarBackfillService,
  META_CDN_HOST_PATTERN,
  isMetaCdnUrl,
} from './avatar-backfill.service';
import { db } from '../../drizzle/db';

jest.mock('../../drizzle/db', () => ({ db: { execute: jest.fn() } }));

const execute = (db as unknown as { execute: jest.Mock }).execute;
const dialect = new PgDialect();
const textOf = (q: SQL) => dialect.sqlToQuery(q);

interface Candidate {
  channel_id: number;
  author_platform_id: string;
  platform: 'facebook' | 'instagram';
  workspace_id: string;
}

/** Scripts db.execute: candidate pages in order, then UPDATE results. */
function scriptDb(
  pages: Candidate[][],
  updated: Array<{ workspace_id: string; thread_key: string }> = [
    { workspace_id: 'ws-1', thread_key: '7:page:psid' },
  ],
) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  execute.mockReset().mockImplementation((q: SQL) => {
    const rendered = textOf(q);
    queries.push(rendered);
    if (rendered.sql.includes('UPDATE inbox_items')) {
      return Promise.resolve({ rows: updated });
    }
    return Promise.resolve({ rows: pages.shift() ?? [] });
  });
  return queries;
}

/** A Redis that honours NX and EX against Date.now() (fake timers move it). */
class FakeRedis {
  readonly store = new Map<
    string,
    { value: string; expiresAt: number | null }
  >();

  private live(key: string) {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    return entry;
  }

  get = jest.fn((key: string) =>
    Promise.resolve(this.live(key)?.value ?? null),
  );

  set = jest.fn(
    (key: string, value: string, mode?: 'EX', ttl?: number, nx?: 'NX') => {
      if (nx === 'NX' && this.live(key)) return Promise.resolve(null);
      this.store.set(key, {
        value,
        expiresAt: mode === 'EX' ? Date.now() + ttl! * 1000 : null,
      });
      return Promise.resolve('OK' as const);
    },
  );

  expire = jest.fn((key: string, ttl: number) => {
    const entry = this.live(key);
    if (!entry) return Promise.resolve(0);
    entry.expiresAt = Date.now() + ttl * 1000;
    return Promise.resolve(1);
  });

  del = jest.fn((key: string) =>
    Promise.resolve(this.store.delete(key) ? 1 : 0),
  );
}

function setup(
  opts: {
    flag?: string;
    ready?: boolean;
    claim?: 'OK' | null;
    redis?: FakeRedis;
  } = {},
) {
  const config = {
    get: jest.fn((k: string) =>
      k === 'INBOX_AVATAR_BACKFILL' ? opts.flag : undefined,
    ),
  };
  const r2 = { isReady: jest.fn(() => opts.ready ?? true) };
  const redis = opts.redis ?? {
    get: jest.fn(() => Promise.resolve(null as string | null)),
    set: jest.fn<Promise<'OK' | null>, unknown[]>(() =>
      Promise.resolve(opts.claim === undefined ? 'OK' : opts.claim),
    ),
    expire: jest.fn<Promise<number>, unknown[]>(() => Promise.resolve(1)),
    del: jest.fn(() => Promise.resolve(1)),
  };
  const channels = { getAccessToken: jest.fn(() => Promise.resolve('tok')) };
  const facebook = {
    getMessengerUserProfile: jest.fn(() =>
      Promise.resolve({
        name: 'Ana',
        firstName: 'Ana',
        profilePictureUrl: 'https://scontent.xx.fbcdn.net/p.jpg',
      }),
    ),
  };
  const instagram = {
    getInstagramUserProfile: jest.fn(() =>
      Promise.resolve({
        name: 'Bo',
        username: 'bo',
        profilePictureUrl: 'https://scontent.cdninstagram.com/p.jpg',
      }),
    ),
  };
  const rehost = {
    rehost: jest.fn(
      (i: { platformUserId: string }) =>
        Promise.resolve(
          `https://media.test/inbox/avatars/${i.platformUserId}.jpg?v=1`,
        ) as Promise<string | null>,
    ),
  };
  const sync = { syncThread: jest.fn(() => Promise.resolve({})) };
  const service = new AvatarBackfillService(
    config as never,
    r2 as never,
    redis as never,
    channels as never,
    facebook as never,
    instagram as never,
    rehost as never,
    sync as never,
  );
  jest
    .spyOn(service as unknown as { sleep: () => Promise<void> }, 'sleep')
    .mockResolvedValue(undefined);
  return {
    service,
    config,
    r2,
    redis,
    channels,
    facebook,
    instagram,
    rehost,
    sync,
  };
}

const fb = (id: string, channel = 7): Candidate => ({
  channel_id: channel,
  author_platform_id: id,
  platform: 'facebook',
  workspace_id: 'ws-1',
});

describe('isMetaCdnUrl', () => {
  it('matches Meta CDN hosts only', () => {
    expect(isMetaCdnUrl('https://scontent.xx.fbcdn.net/v/p.jpg?oe=1')).toBe(
      true,
    );
    expect(isMetaCdnUrl('https://scontent-lhr8-1.cdninstagram.com/p.jpg')).toBe(
      true,
    );
    expect(isMetaCdnUrl('https://platform-lookaside.fbsbx.com/x?psid=1')).toBe(
      true,
    );
    expect(
      isMetaCdnUrl('https://media.test/inbox/avatars/facebook/1.jpg'),
    ).toBe(false);
    expect(isMetaCdnUrl('https://evilfbcdn.net/p.jpg')).toBe(false);
    expect(isMetaCdnUrl('https://media.test/x?u=fbcdn.net')).toBe(false);
    expect(isMetaCdnUrl('not a url')).toBe(false);
  });

  it('the SQL pattern agrees with it', () => {
    const re = new RegExp(META_CDN_HOST_PATTERN, 'i');
    for (const url of [
      'https://scontent.xx.fbcdn.net/v/p.jpg?oe=1',
      'https://scontent-lhr8-1.cdninstagram.com/p.jpg',
      'https://platform-lookaside.fbsbx.com/x?psid=1',
      'https://media.test/inbox/avatars/facebook/1.jpg',
      'https://evilfbcdn.net/p.jpg',
      'https://media.test/x?u=fbcdn.net',
    ]) {
      expect(re.test(url)).toBe(isMetaCdnUrl(url));
    }
  });
});

describe('AvatarBackfillService.runOnce', () => {
  it('claims the flag with NX, refreshes each author, syncs their threads, marks done', async () => {
    const queries = scriptDb([[fb('p1')]]);
    const { service, redis, rehost, sync, facebook } = setup();

    const totals = await service.runOnce();

    expect(redis.set.mock.calls[0]).toEqual([
      AVATAR_BACKFILL_FLAG,
      'running',
      'EX',
      expect.any(Number),
      'NX',
    ]);
    expect(AVATAR_BACKFILL_FLAG).toBe('inbox:avatar-backfill:v1');
    expect(facebook.getMessengerUserProfile).toHaveBeenCalledWith('p1', 'tok');
    expect(rehost.rehost).toHaveBeenCalledWith({
      platform: 'facebook',
      platformUserId: 'p1',
      sourceUrl: 'https://scontent.xx.fbcdn.net/p.jpg',
    });
    const update = queries.find((q) => q.sql.includes('UPDATE inbox_items'));
    expect(update?.params).toEqual(
      expect.arrayContaining([
        'https://media.test/inbox/avatars/p1.jpg?v=1',
        7,
        'p1',
      ]),
    );
    expect(sync.syncThread).toHaveBeenCalledWith('ws-1', '7:page:psid');
    expect(redis.set).toHaveBeenLastCalledWith(AVATAR_BACKFILL_FLAG, 'done');
    expect(totals).toEqual(
      expect.objectContaining({
        authorsUpdated: 1,
        rowsUpdated: 1,
        threadsSynced: 1,
      }),
    );
  });

  it('pages through candidates by a (channel, author) cursor', async () => {
    const queries = scriptDb([[fb('p1'), fb('p2')], [fb('p3', 9)], []]);
    const { service } = setup();

    const totals = await service.runOnce();

    expect(totals?.authorsUpdated).toBe(3);
    const selects = queries.filter((q) => !q.sql.includes('UPDATE'));
    expect(selects).toHaveLength(3);
    expect(selects[1].params).toEqual(expect.arrayContaining([7, 'p2']));
    expect(selects[2].params).toEqual(expect.arrayContaining([9, 'p3']));
  });

  it('uses the Instagram profile for an Instagram author', async () => {
    scriptDb([[{ ...fb('ig1'), platform: 'instagram' }]]);
    const { service, instagram, rehost } = setup();

    await service.runOnce();

    expect(instagram.getInstagramUserProfile).toHaveBeenCalledWith(
      'ig1',
      'tok',
    );
    expect(rehost.rehost).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'instagram', platformUserId: 'ig1' }),
    );
  });

  it('waits about a second between profile calls', async () => {
    scriptDb([[fb('p1'), fb('p2')]]);
    const { service } = setup();
    const sleep = jest.spyOn(
      service as unknown as { sleep: () => Promise<void> },
      'sleep',
    );

    await service.runOnce();

    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1000);
  });

  it('a channel whose token cannot be read is skipped, the others still run', async () => {
    scriptDb([[fb('p1', 7), fb('p2', 7), fb('p3', 9)]]);
    const { service, channels, facebook } = setup();
    channels.getAccessToken.mockImplementation(((id: number) =>
      id === 7
        ? Promise.reject(new Error('token expired'))
        : Promise.resolve('tok9')) as never);

    const totals = await service.runOnce();

    expect(channels.getAccessToken).toHaveBeenCalledTimes(2);
    expect(facebook.getMessengerUserProfile).toHaveBeenCalledTimes(1);
    expect(facebook.getMessengerUserProfile).toHaveBeenCalledWith('p3', 'tok9');
    expect(totals?.channelsStopped).toBe(1);
  });

  it('stops a channel after five profile failures in a row', async () => {
    scriptDb([[1, 2, 3, 4, 5, 6, 7].map((n) => fb(`p${n}`))]);
    const { service, facebook } = setup();
    facebook.getMessengerUserProfile.mockResolvedValue(null as never);

    const totals = await service.runOnce();

    expect(facebook.getMessengerUserProfile).toHaveBeenCalledTimes(5);
    expect(totals?.channelsStopped).toBe(1);
  });

  it('a failed rehost writes nothing', async () => {
    const queries = scriptDb([[fb('p1')]]);
    const { service, rehost, sync } = setup();
    rehost.rehost.mockResolvedValue(null);

    await service.runOnce();

    expect(queries.some((q) => q.sql.includes('UPDATE'))).toBe(false);
    expect(sync.syncThread).not.toHaveBeenCalled();
  });

  it('runs nowhere when another instance holds the flag', async () => {
    scriptDb([[fb('p1')]]);
    const { service, facebook } = setup({ claim: null });

    await expect(service.runOnce()).resolves.toBeNull();
    expect(execute).not.toHaveBeenCalled();
    expect(facebook.getMessengerUserProfile).not.toHaveBeenCalled();
  });

  it('a crash releases the flag so a later boot resumes', async () => {
    execute.mockReset().mockRejectedValue(new Error('db down'));
    const { service, redis } = setup();

    await expect(service.runOnce()).resolves.toBeNull();
    expect(redis.del).toHaveBeenCalledWith(AVATAR_BACKFILL_FLAG);
    expect(redis.set).not.toHaveBeenCalledWith(AVATAR_BACKFILL_FLAG, 'done');
  });

  it('reads only live channels: not disconnected, not locked (is_active)', async () => {
    const queries = scriptDb([[]]);
    const { service } = setup();

    await service.runOnce();

    const select = queries[0];
    expect(select.sql).toContain("c.connection_status <> 'disconnected'");
    expect(select.sql).toMatch(/\bc\.is_active = true\b/);
    expect(select.params).toEqual([META_CDN_HOST_PATTERN, 0, '', 50]);
  });

  it('claims for ten minutes and renews the claim after every batch', async () => {
    scriptDb([[fb('p1'), fb('p2')], [fb('p3', 9)], []]);
    const { service, redis } = setup();

    await service.runOnce();

    expect(redis.set.mock.calls[0]).toEqual([
      AVATAR_BACKFILL_FLAG,
      'running',
      'EX',
      600,
      'NX',
    ]);
    expect(redis.expire.mock.calls).toEqual([
      [AVATAR_BACKFILL_FLAG, 600],
      [AVATAR_BACKFILL_FLAG, 600],
    ]);
  });

  it('a claim that lapsed mid-run stops the run, neither done nor released', async () => {
    const queries = scriptDb([[fb('p1')], [fb('p2')], []]);
    const { service, redis, facebook } = setup();
    redis.expire.mockResolvedValue(0);

    await service.runOnce();

    expect(facebook.getMessengerUserProfile).toHaveBeenCalledTimes(1);
    expect(queries.filter((q) => !q.sql.includes('UPDATE'))).toHaveLength(1);
    expect(redis.set).not.toHaveBeenCalledWith(AVATAR_BACKFILL_FLAG, 'done');
    expect(redis.del).not.toHaveBeenCalled();
  });

  it('stopped channels leave the flag partial for a day and are named in the log', async () => {
    scriptDb([[fb('p1', 7), fb('p2', 9), fb('p3', 12)]]);
    const { service, redis, channels } = setup();
    channels.getAccessToken.mockImplementation(((id: number) =>
      id === 9
        ? Promise.resolve('tok')
        : Promise.reject(new Error('token expired'))) as never);
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();

    await service.runOnce();

    expect(redis.set).toHaveBeenLastCalledWith(
      AVATAR_BACKFILL_FLAG,
      'partial',
      'EX',
      86_400,
    );
    expect(redis.set).not.toHaveBeenCalledWith(AVATAR_BACKFILL_FLAG, 'done');
    const line = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(line).toContain('channels 7, 12');
    log.mockRestore();
  });

  it('a shutdown mid-run releases the flag instead of marking done', async () => {
    scriptDb([[fb('p1'), fb('p2')]]);
    const { service, redis, facebook } = setup();
    facebook.getMessengerUserProfile.mockImplementation((() => {
      service.onApplicationShutdown();
      return Promise.resolve(null);
    }) as never);

    await service.runOnce();

    expect(facebook.getMessengerUserProfile).toHaveBeenCalledTimes(1);
    expect(redis.del).toHaveBeenCalledWith(AVATAR_BACKFILL_FLAG);
    expect(redis.set).not.toHaveBeenCalledWith(AVATAR_BACKFILL_FLAG, 'done');
  });
});

describe('AvatarBackfillService.onApplicationBootstrap', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('starts in the background, later, not during boot', async () => {
    const { service } = setup();
    const run = jest.spyOn(service, 'runOnce').mockResolvedValue(null);

    service.onApplicationBootstrap();
    expect(run).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(1);
    service.onApplicationShutdown();
  });

  it('a killed run resumes once its claim lapses, without a deploy, then stops trying', async () => {
    const redis = new FakeRedis();
    // A worker was SIGKILLed mid-run: its claim is left, renewed no more.
    await redis.set(AVATAR_BACKFILL_FLAG, 'running', 'EX', 600, 'NX');
    redis.set.mockClear();
    const queries = scriptDb([[fb('p1')], []]);
    const { service, facebook } = setup({ redis });

    service.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(queries).toHaveLength(0);

    await jest.advanceTimersByTimeAsync(15 * 60_000);
    expect(facebook.getMessengerUserProfile).toHaveBeenCalledWith('p1', 'tok');
    expect(await redis.get(AVATAR_BACKFILL_FLAG)).toBe('done');

    const claims = redis.set.mock.calls.length;
    await jest.advanceTimersByTimeAsync(3 * 15 * 60_000);
    expect(redis.set.mock.calls.length).toBe(claims);
    service.onApplicationShutdown();
  });

  it('never runs while another worker holds the claim', async () => {
    const redis = new FakeRedis();
    await redis.set(AVATAR_BACKFILL_FLAG, 'running', 'EX', 600, 'NX');
    scriptDb([[fb('p1')], []]);
    const { service } = setup({ redis });

    service.onApplicationBootstrap();
    // An hour of retries while the other worker renews its claim per batch.
    for (let i = 0; i < 12; i += 1) {
      await jest.advanceTimersByTimeAsync(5 * 60_000);
      await redis.expire(AVATAR_BACKFILL_FLAG, 600);
    }

    expect(execute).not.toHaveBeenCalled();
    service.onApplicationShutdown();
  });

  it('a run longer than the retry interval is never started twice on one worker', async () => {
    const redis = new FakeRedis();
    const queries = scriptDb([[fb('p1')], []]);
    const { service, facebook } = setup({ redis });
    let finish: (v: null) => void = () => undefined;
    facebook.getMessengerUserProfile.mockImplementation(
      () => new Promise((resolve) => (finish = resolve)) as never,
    );

    service.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(60_000);
    await jest.advanceTimersByTimeAsync(2 * 15 * 60_000);

    expect(queries).toHaveLength(1);
    expect(facebook.getMessengerUserProfile).toHaveBeenCalledTimes(1);
    finish(null);
    await jest.advanceTimersByTimeAsync(0);
    service.onApplicationShutdown();
  });

  it('INBOX_AVATAR_BACKFILL=off disables it', () => {
    const { service, config } = setup({ flag: 'off' });
    const run = jest.spyOn(service, 'runOnce').mockResolvedValue(null);

    service.onApplicationBootstrap();
    jest.advanceTimersByTime(10 * 60_000);

    expect(config.get).toHaveBeenCalledWith('INBOX_AVATAR_BACKFILL');
    expect(run).not.toHaveBeenCalled();
  });

  it('skips everything when R2 is not configured', () => {
    const { service } = setup({ ready: false });
    const run = jest.spyOn(service, 'runOnce').mockResolvedValue(null);

    service.onApplicationBootstrap();
    jest.advanceTimersByTime(10 * 60_000);

    expect(run).not.toHaveBeenCalled();
  });

  it('a shutdown before the start cancels it', () => {
    const { service } = setup();
    const run = jest.spyOn(service, 'runOnce').mockResolvedValue(null);

    service.onApplicationBootstrap();
    service.onApplicationShutdown();
    jest.advanceTimersByTime(10 * 60_000);

    expect(run).not.toHaveBeenCalled();
  });
});
