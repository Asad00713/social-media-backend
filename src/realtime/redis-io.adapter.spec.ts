import type { Server } from 'socket.io';
import { RedisIoAdapter, redisOptionsFromEnv } from './redis-io.adapter';

describe('redisOptionsFromEnv', () => {
  it('maps the REDIS_* variables, the same ones BullMQ reads', () => {
    expect(
      redisOptionsFromEnv({
        REDIS_HOST: 'h',
        REDIS_PORT: '6380',
        REDIS_PASSWORD: 'p',
        REDIS_TLS: 'true',
      }),
    ).toMatchObject({ host: 'h', port: 6380, password: 'p', tls: {} });
  });

  it('adds no tls key unless REDIS_TLS is true', () => {
    expect(redisOptionsFromEnv({ REDIS_HOST: 'h' })).not.toHaveProperty('tls');
  });

  it('defaults to localhost:6379', () => {
    expect(redisOptionsFromEnv({})).toMatchObject({
      host: 'localhost',
      port: 6379,
    });
  });
});

describe('RedisIoAdapter', () => {
  const servers: Server[] = [];
  const adapters: RedisIoAdapter[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0))
      await new Promise<void>((r) => void s.close(() => r()));
    for (const a of adapters.splice(0)) await a.dispose();
  });

  it('falls back when Redis does not connect', async () => {
    const adapter = new RedisIoAdapter();
    adapters.push(adapter);
    const ok = await adapter.connectToRedis(
      { host: '127.0.0.1', port: 1, retryStrategy: () => null },
      300,
    );
    expect(ok).toBe(false);

    const server = adapter.createIOServer(0);
    servers.push(server);
    expect(server.of('/').adapter.constructor.name).toBe('Adapter');
  });

  const live = process.env.REDIS_TEST === '1' ? it : it.skip;

  live('bridges two servers over Redis', async () => {
    const options = redisOptionsFromEnv(process.env);
    const a = new RedisIoAdapter();
    const b = new RedisIoAdapter();
    adapters.push(a, b);
    expect(await a.connectToRedis(options)).toBe(true);
    expect(await b.connectToRedis(options)).toBe(true);

    const serverA = a.createIOServer(0);
    const serverB = b.createIOServer(0);
    servers.push(serverA, serverB);

    const received = new Promise<unknown>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('no message in 2s')), 2000);
      serverB.of('/realtime').on('ping', (v: unknown) => {
        clearTimeout(t);
        resolve(v);
      });
    });
    // Let B's subscription reach Redis before A publishes.
    await new Promise((r) => setTimeout(r, 200));
    serverA.of('/realtime').serverSideEmit('ping', 42);

    await expect(received).resolves.toBe(42);
  });
});
