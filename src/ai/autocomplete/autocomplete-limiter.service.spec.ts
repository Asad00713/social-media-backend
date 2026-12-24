import {
  AUTOCOMPLETE_HOURLY_LIMIT,
  AutocompleteLimiter,
  keyOf,
  type AutocompleteLimiterRedis,
} from './autocomplete-limiter.service';

/** An in-memory stand-in for the three Redis calls. */
function memoryRedis() {
  const store = new Map<string, number>();
  const ttl = new Map<string, number>();
  const redis: AutocompleteLimiterRedis & {
    store: typeof store;
    ttl: typeof ttl;
  } = {
    store,
    ttl,
    get: jest.fn((k: string) =>
      Promise.resolve(store.has(k) ? String(store.get(k)) : null),
    ),
    incr: jest.fn((k: string) => {
      store.set(k, (store.get(k) ?? 0) + 1);
      return Promise.resolve(store.get(k) as number);
    }),
    expire: jest.fn((k: string, s: number) => {
      ttl.set(k, s);
      return Promise.resolve(1);
    }),
  };
  return redis;
}

const NOW = Date.UTC(2026, 11, 24, 10, 30);

describe('AutocompleteLimiter', () => {
  it(`allows ${AUTOCOMPLETE_HOURLY_LIMIT} suggestions an hour, then refuses`, async () => {
    const redis = memoryRedis();
    const limiter = new AutocompleteLimiter(redis);
    for (let i = 0; i < AUTOCOMPLETE_HOURLY_LIMIT; i++) {
      expect(await limiter.exhausted('u1', NOW)).toBe(false);
      expect(await limiter.consume('u1', NOW)).toBe(true);
    }
    expect(await limiter.exhausted('u1', NOW)).toBe(true);
    expect(await limiter.consume('u1', NOW)).toBe(false);
  });

  it('counts per user', async () => {
    const redis = memoryRedis();
    const limiter = new AutocompleteLimiter(redis);
    for (let i = 0; i < AUTOCOMPLETE_HOURLY_LIMIT; i++) {
      await limiter.consume('u1', NOW);
    }
    expect(await limiter.exhausted('u1', NOW)).toBe(true);
    expect(await limiter.exhausted('u2', NOW)).toBe(false);
    expect(await limiter.consume('u2', NOW)).toBe(true);
  });

  it('starts again in the next clock hour', async () => {
    const redis = memoryRedis();
    const limiter = new AutocompleteLimiter(redis);
    for (let i = 0; i < AUTOCOMPLETE_HOURLY_LIMIT; i++) {
      await limiter.consume('u1', NOW);
    }
    const nextHour = NOW + 30 * 60 * 1000;
    expect(keyOf('u1', nextHour)).not.toBe(keyOf('u1', NOW));
    expect(await limiter.exhausted('u1', nextHour)).toBe(false);
  });

  it('sets the expiry once, on the first suggestion of the hour, past the hour', async () => {
    const redis = memoryRedis();
    const limiter = new AutocompleteLimiter(redis);
    await limiter.consume('u1', NOW);
    await limiter.consume('u1', NOW);
    expect(redis.ttl.size).toBe(1);
    expect(
      (redis as unknown as { expire: jest.Mock }).expire.mock.calls,
    ).toHaveLength(1);
    expect(redis.ttl.get(keyOf('u1', NOW))).toBeGreaterThan(3600);
  });

  it('fails CLOSED when Redis is unreachable', async () => {
    const broken: AutocompleteLimiterRedis = {
      get: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      incr: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      expire: jest.fn(),
    };
    const limiter = new AutocompleteLimiter(broken);
    expect(await limiter.exhausted('u1', NOW)).toBe(true);
    expect(await limiter.consume('u1', NOW)).toBe(false);
  });
});
