import Redis from 'ioredis';
import { randomUUID } from 'crypto';
import { RedisAgentCoordinationStore } from './agent-coordination.store';

/**
 * The Lua behind the lease and the sliding window, against a REAL Redis.
 * Opt-in (WA_AGENT_REDIS_TESTS=1, REDIS_HOST/REDIS_PORT), like the DB specs:
 * CI and laptops without Redis skip it. The in-memory twin the other specs
 * use (test/fakes/agent-coordination.fake.ts) mirrors exactly these cases.
 */
const describeRedis: typeof describe =
  process.env.WA_AGENT_REDIS_TESTS === '1' ? describe : describe.skip;

describeRedis('RedisAgentCoordinationStore (real Redis)', () => {
  let redis: Redis;
  let store: RedisAgentCoordinationStore;
  const prefix = `wa-agent-test:${randomUUID()}:`;

  beforeAll(() => {
    redis = new Redis({
      host: process.env.REDIS_HOST ?? 'localhost',
      port: Number(process.env.REDIS_PORT ?? 6379),
      password: process.env.REDIS_PASSWORD || undefined,
      maxRetriesPerRequest: 1,
    });
    store = new RedisAgentCoordinationStore(redis);
  });
  afterAll(async () => {
    const keys = await redis.keys(`${prefix}*`);
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  });

  it('a lease is exclusive, renewable and releasable only by its owner', async () => {
    const key = `${prefix}lease`;
    expect(await store.acquireLease(key, 'a', 5000)).toBe(true);
    expect(await store.acquireLease(key, 'b', 5000)).toBe(false);
    expect(await store.renewLease(key, 'b', 5000)).toBe(false);
    expect(await store.renewLease(key, 'a', 5000)).toBe(true);
    await store.releaseLease(key, 'b');
    expect(await redis.get(key)).toBe('a');
    await store.releaseLease(key, 'a');
    expect(await redis.get(key)).toBeNull();
  });

  it('an expired lease can be taken over, and the old owner cannot renew it', async () => {
    const key = `${prefix}expire`;
    expect(await store.acquireLease(key, 'a', 50)).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    expect(await store.acquireLease(key, 'b', 5000)).toBe(true);
    expect(await store.renewLease(key, 'a', 5000)).toBe(false);
  });

  it('the window admits `limit` slots, then answers the wait until the oldest leaves', async () => {
    const key = `${prefix}slots`;
    const now = 1_000_000;
    for (let i = 0; i < 12; i++) {
      expect(await store.takeSlot(key, 12, 60_000, now + i, randomUUID())).toBe(
        0,
      );
    }
    expect(await store.takeSlot(key, 12, 60_000, now + 100, randomUUID())).toBe(
      59_900,
    );
    expect(
      await store.takeSlot(key, 12, 60_000, now + 60_001, randomUUID()),
    ).toBe(0);
  });
});
