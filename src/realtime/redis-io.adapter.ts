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
    const pub = new Redis(options);
    const sub = pub.duplicate();
    this.clients = [pub, sub];
    for (const [name, client] of [
      ['pub', pub],
      ['sub', sub],
    ] as const) {
      let lastLog = 0;
      client.on('error', (err: Error) => {
        const now = Date.now();
        if (now - lastLog < ERROR_LOG_INTERVAL_MS) return;
        lastLog = now;
        this.logger.error(`Realtime Redis ${name} error: ${err.message}`);
      });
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
