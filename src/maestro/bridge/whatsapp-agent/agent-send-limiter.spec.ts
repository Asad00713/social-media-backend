import { InMemoryAgentCoordinationStore } from '../../../../test/fakes/agent-coordination.fake';
import {
  AGENT_MEDIA_LIMIT_PER_MIN,
  AGENT_SEND_LIMIT_PER_MIN,
  AgentSendLimiter,
  limiterKey,
} from './agent-send-limiter';

/** A virtual clock the limiter sleeps on: sleeping advances time instantly. */
function virtualClock() {
  let t = 1_000_000;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: (ms: number) => {
      sleeps.push(ms);
      t += ms;
      return Promise.resolve();
    },
    advance: (ms: number) => (t += ms),
    sleeps,
  };
}

describe('AgentSendLimiter', () => {
  it('the 13th send inside 60 s waits for its slot instead of throwing', async () => {
    const clock = virtualClock();
    const store = new InMemoryAgentCoordinationStore(clock.now);
    const limiter = new AgentSendLimiter(store, clock);
    const sentAt: number[] = [];
    const sends = Array.from({ length: AGENT_SEND_LIMIT_PER_MIN + 1 }, () =>
      limiter.send('agent-1', () => {
        sentAt.push(clock.now());
        return Promise.resolve('ok');
      }),
    );
    await expect(Promise.all(sends)).resolves.toHaveLength(13);
    expect(clock.sleeps).toHaveLength(1);
    // The 13th went out once the first left the 60 s window.
    expect(sentAt[12] - sentAt[0]).toBeGreaterThanOrEqual(60_000);
    expect(sentAt.slice(0, 12).every((t) => t === sentAt[0])).toBe(true);
  });

  it('serialises sends per agent: the next starts only after the previous settled', async () => {
    const store = new InMemoryAgentCoordinationStore();
    const limiter = new AgentSendLimiter(store);
    const log: string[] = [];
    let release!: () => void;
    const first = limiter.send('a', async () => {
      log.push('1-start');
      await new Promise<void>((r) => (release = r));
      log.push('1-end');
    });
    const second = limiter.send('a', () => {
      log.push('2-start');
      return Promise.resolve();
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(log).toEqual(['1-start']);
    release();
    await Promise.all([first, second]);
    expect(log).toEqual(['1-start', '1-end', '2-start']);
  });

  it('a failed send rejects only its caller; the chain carries on', async () => {
    const limiter = new AgentSendLimiter(new InMemoryAgentCoordinationStore());
    const bad = limiter.send('a', () => Promise.reject(new Error('boom')));
    const good = limiter.send('a', () => Promise.resolve('fine'));
    await expect(bad).rejects.toThrow('boom');
    await expect(good).resolves.toBe('fine');
  });

  it('two agents do not share a window', async () => {
    const clock = virtualClock();
    const limiter = new AgentSendLimiter(
      new InMemoryAgentCoordinationStore(clock.now),
      clock,
    );
    for (let i = 0; i < 12; i++)
      await limiter.send('a', () => Promise.resolve());
    await limiter.send('b', () => Promise.resolve());
    expect(clock.sleeps).toHaveLength(0);
  });

  it('fails open when Redis is down (WhatsApp still enforces the hard limit)', async () => {
    const store = new InMemoryAgentCoordinationStore();
    store.down = true;
    const limiter = new AgentSendLimiter(store);
    await expect(limiter.send('a', () => Promise.resolve(1))).resolves.toBe(1);
    await expect(limiter.tryStatus('a')).resolves.toBe(true);
  });

  it('statuses never wait: over the limit they are skipped', async () => {
    const clock = virtualClock();
    const limiter = new AgentSendLimiter(
      new InMemoryAgentCoordinationStore(clock.now),
      clock,
    );
    const results: boolean[] = [];
    for (let i = 0; i < 13; i++) results.push(await limiter.tryStatus('a'));
    expect(results.filter(Boolean)).toHaveLength(12);
    expect(results[12]).toBe(false);
    expect(clock.sleeps).toHaveLength(0);
  });

  it('media calls count in their own window per method, not in the send one', async () => {
    const clock = virtualClock();
    const store = new InMemoryAgentCoordinationStore(clock.now);
    const limiter = new AgentSendLimiter(store, clock);
    await limiter.media('a', 'get', () => Promise.resolve(1));
    await limiter.media('a', 'post', () => Promise.resolve(1));
    expect(store.windows.get(limiterKey('media-get', 'a'))).toHaveLength(1);
    expect(store.windows.get(limiterKey('media-post', 'a'))).toHaveLength(1);
    expect(store.windows.get(limiterKey('messages', 'a'))).toBeUndefined();
  });

  it('the 13th media GET in 60 s waits for its slot', async () => {
    const clock = virtualClock();
    const limiter = new AgentSendLimiter(
      new InMemoryAgentCoordinationStore(clock.now),
      clock,
    );
    const at: number[] = [];
    for (let i = 0; i < AGENT_MEDIA_LIMIT_PER_MIN + 1; i++) {
      await limiter.media('a', 'get', () => {
        at.push(clock.now());
        return Promise.resolve();
      });
    }
    expect(clock.sleeps).toHaveLength(1);
    expect(at[12] - at[0]).toBeGreaterThanOrEqual(60_000);
  });

  it('tryMedia never waits: over the limit it says no', async () => {
    const clock = virtualClock();
    const limiter = new AgentSendLimiter(
      new InMemoryAgentCoordinationStore(clock.now),
      clock,
    );
    const results: boolean[] = [];
    for (let i = 0; i < 13; i++) {
      results.push(await limiter.tryMedia('a', 'post'));
    }
    expect(results.filter(Boolean)).toHaveLength(12);
    expect(results[12]).toBe(false);
    // Another method still has its own room.
    await expect(limiter.tryMedia('a', 'get')).resolves.toBe(true);
    expect(clock.sleeps).toHaveLength(0);
  });
});
