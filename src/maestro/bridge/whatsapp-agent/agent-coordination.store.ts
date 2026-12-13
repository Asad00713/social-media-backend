/**
 * The two cross-process primitives the WhatsApp agent bridge needs, behind
 * one narrow interface so the supervisor and limiter are tested against an
 * in-memory twin (`test/fakes/agent-coordination.fake.ts`) with the same
 * semantics.
 *
 * - **Lease** (`SET key owner PX ttl NX`, compare-and-PEXPIRE, compare-and-DEL):
 *   WhatsApp allows ONE poll per agent at a time -- a second poll replaces
 *   the first with 409/1752041 (manual §5). With two worker replicas, or old
 *   and new instances overlapping in a rolling deploy, the lease is what
 *   keeps them from fighting over one agent. The renew and release only act
 *   when the value is still OURS, so an instance whose lease expired can
 *   never extend or delete the new owner's.
 * - **Sliding-window slot** (sorted set): WhatsApp counts 12 sends/min and 12
 *   statuses/min per agent over a rolling 60 s (manual §6). Taking a slot
 *   returns 0, or how long until the oldest slot leaves the window.
 */
export interface AgentCoordinationStore {
  acquireLease(key: string, owner: string, ttlMs: number): Promise<boolean>;
  renewLease(key: string, owner: string, ttlMs: number): Promise<boolean>;
  releaseLease(key: string, owner: string): Promise<void>;
  /** 0 = slot taken; otherwise ms until one frees. */
  takeSlot(
    key: string,
    limit: number,
    windowMs: number,
    nowMs: number,
    member: string,
  ): Promise<number>;
}

/** The ioredis surface this uses. */
export interface CoordinationRedis {
  set(
    key: string,
    value: string,
    mode: 'PX',
    ttlMs: number,
    flag: 'NX',
  ): Promise<'OK' | null>;
  /** Redis EVAL -- only ever the constant Lua scripts below; keys/values are ARGV. */
  eval(
    script: string,
    numKeys: number,
    ...args: Array<string | number>
  ): Promise<unknown>;
}

/** DI tokens: the dedicated ioredis client and the store built on it. */
export const WA_AGENT_REDIS = 'WA_AGENT_REDIS';
export const WA_AGENT_STORE_TOKEN = 'WA_AGENT_STORE';

/** A hung Redis must not stall a poll loop or a reply (see cron-lock.service). */
const REDIS_TIMEOUT_MS = 2000;

const RENEW_LUA = `if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0`;

const RELEASE_LUA = `if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`;

const SLOT_LUA = `local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
if redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[3]) then
  redis.call('ZADD', KEYS[1], now, ARGV[4])
  redis.call('PEXPIRE', KEYS[1], window)
  return 0
end
local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
local wait = tonumber(oldest[2]) + window - now
if wait < 1 then wait = 1 end
return wait`;

function withTimeout<T>(p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`redis timeout after ${REDIS_TIMEOUT_MS} ms`)),
      REDIS_TIMEOUT_MS,
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

export class RedisAgentCoordinationStore implements AgentCoordinationStore {
  constructor(private readonly redis: CoordinationRedis) {}

  async acquireLease(key: string, owner: string, ttlMs: number) {
    const ok = await withTimeout(this.redis.set(key, owner, 'PX', ttlMs, 'NX'));
    return ok === 'OK';
  }

  async renewLease(key: string, owner: string, ttlMs: number) {
    const r = await withTimeout(
      this.redis.eval(RENEW_LUA, 1, key, owner, ttlMs),
    );
    return Number(r) === 1;
  }

  async releaseLease(key: string, owner: string) {
    await withTimeout(this.redis.eval(RELEASE_LUA, 1, key, owner));
  }

  async takeSlot(
    key: string,
    limit: number,
    windowMs: number,
    nowMs: number,
    member: string,
  ) {
    const r = await withTimeout(
      this.redis.eval(SLOT_LUA, 1, key, nowMs, windowMs, limit, member),
    );
    return Number(r);
  }
}
