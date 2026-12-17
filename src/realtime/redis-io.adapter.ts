import { Logger } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis, { type RedisOptions } from 'ioredis';
import type { Server, ServerOptions } from 'socket.io';
import { closeRedisConnection } from '../common/redis-connection-closer';

/** One ioredis `error` log per client per minute: a Redis outage would
 *  otherwise print a line per reconnect attempt. */
const ERROR_LOG_INTERVAL_MS = 60_000;

/**
 * Redis options from the same variables BullMQ and every other Redis client
 * in this app read (REDIS_HOST / PORT / PASSWORD / TLS). There is no
 * REDIS_URL in this codebase.
 */
export function redisOptionsFromEnv(env: NodeJS.ProcessEnv): RedisOptions {
  return {
    host: env.REDIS_HOST || 'localhost',
    port: Number(env.REDIS_PORT) || 6379,
    password: env.REDIS_PASSWORD || undefined,
    ...(env.REDIS_TLS === 'true' && { tls: {} }),
  };
}

/**
 * Makes each named promise method of `client` resolve with `0` instead of
 * rejecting, after reporting the error.
 *
 * `@socket.io/redis-adapter` calls `publish` / `subscribe` without awaiting
 * or catching them. During a Redis outage every emit would reject unhandled,
 * which kills the process when no `unhandledRejection` handler is installed
 * (and floods Sentry when one is). A lost realtime emit is acceptable; the
 * frontend refetches on reconnect.
 */
export function catchRejections<T extends object>(
  client: T,
  methods: readonly (keyof T & string)[],
  onError: (method: string, err: Error) => void,
): void {
  for (const method of methods) {
    const original = client[method];
    if (typeof original !== 'function') continue;
    const fn = original as (...a: unknown[]) => unknown;
    (client as Record<string, unknown>)[method] = (...args: unknown[]) => {
      const result: unknown = Reflect.apply(fn, client, args);
      return Promise.resolve(result).catch((err: unknown) => {
        onError(method, err instanceof Error ? err : new Error(String(err)));
        return 0;
      });
    };
  }
}

/**
 * socket.io over Redis, so an emit on ANY process reaches the sockets of
 * EVERY process.
 *
 * Why it exists: inbox ingest (Discord, Telegram, Slack, WhatsApp) runs in
 * BullMQ processors on the worker (`ROLE=worker`), while browsers hold their
 * socket on web. With socket.io's default in-process adapter, the worker's
 * `server.to(room).emit(...)` reached no one: the open chat stayed stale until
 * a reload. With this adapter the emit is published to Redis and the web
 * process delivers it. Room operations (`disconnectSockets`, `socketsLeave`)
 * now act on every instance too.
 *
 * If Redis cannot be reached at boot the app still starts, on the in-process
 * adapter (today's behaviour), and says so in the log.
 */
export class RedisIoAdapter extends IoAdapter {
  private readonly logger = new Logger(RedisIoAdapter.name);
  private adapterConstructor: ReturnType<typeof createAdapter> | null = null;
  private clients: Redis[] = [];

  /** Resolves `true` once both pub and sub are ready, `false` on failure or
   *  timeout (after closing what it opened). Never rejects. */
  async connectToRedis(
    options: RedisOptions,
    timeoutMs = 5000,
  ): Promise<boolean> {
    // pub fails fast while disconnected: an emit buffered through an outage
    // is stale by the time it would send. sub keeps the offline queue, so it
    // re-subscribes on reconnect.
    const pub = new Redis({ ...options, enableOfflineQueue: false });
    const sub = pub.duplicate({ enableOfflineQueue: true });
    this.clients = [pub, sub];
    for (const [name, client] of [
      ['pub', pub],
      ['sub', sub],
    ] as const) {
      const report = this.throttledErrorLog(name);
      client.on('error', (err: Error) => report(err.message));
      catchRejections(
        client,
        name === 'pub'
          ? ['publish']
          : ['subscribe', 'psubscribe', 'unsubscribe', 'punsubscribe'],
        (method, err) => report(`${method} failed: ${err.message}`),
      );
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all([readyOf(pub), readyOf(sub)]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`not ready after ${timeoutMs}ms`)),
            timeoutMs,
          );
        }),
      ]);
      this.adapterConstructor = createAdapter(pub, sub);
      this.logger.log('Realtime Redis adapter connected');
      return true;
    } catch (err) {
      await this.closeClients();
      this.logger.error(
        `Realtime Redis adapter unavailable: ${(err as Error).message}; using in-process adapter`,
      );
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  createIOServer(port: number, options?: ServerOptions): Server {
    const server = super.createIOServer(port, options) as Server;
    if (this.adapterConstructor) server.adapter(this.adapterConstructor);
    return server;
  }

  async dispose(): Promise<void> {
    await this.closeClients();
  }

  /** One log line per client per minute, whatever the error. */
  private throttledErrorLog(name: string): (message: string) => void {
    let lastLog = 0;
    return (message) => {
      const now = Date.now();
      if (now - lastLog < ERROR_LOG_INTERVAL_MS) return;
      lastLog = now;
      this.logger.error(`Realtime Redis ${name} error: ${message}`);
    };
  }

  private async closeClients(): Promise<void> {
    const clients = this.clients;
    this.clients = [];
    this.adapterConstructor = null;
    // A client that already ended (refused at boot, retries off) is left
    // alone: ioredis's disconnect() on an ended client arms a 2s timer that
    // holds the process open for nothing.
    await Promise.all(
      clients
        .filter((c) => c.status !== 'end')
        .map((c) => closeRedisConnection(c)),
    );
  }
}

/** Resolves when the client is ready; rejects if it ends before that. */
function readyOf(client: Redis): Promise<void> {
  if (client.status === 'ready') return Promise.resolve();
  return new Promise((resolve, reject) => {
    client.once('ready', () => resolve());
    client.once('end', () => reject(new Error('connection closed')));
  });
}
