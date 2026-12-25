import { Inject, Injectable, Logger } from '@nestjs/common';
import { REDIS_CLIENT } from '../../channels/analytics/redis-client.provider';
import type { QueuedUserMessage } from '../maestro.types';

/**
 * The Maestro message queue: what a user types while a turn is running.
 *
 * Hand-rolled (product-specific): four Redis structures and a handful of Lua
 * scripts — the turn rules (only while a turn runs, ten at most, gone once
 * taken) are ours, and no package models them.
 *
 * Lives in Redis so it works across web instances: the POST can land on any
 * of them, and the instance running the turn picks the messages up. Per
 * conversation:
 *   - `turn`  the running turn's id. Set when a web turn starts, removed when
 *             it ends. No turn, no queue (409 NO_ACTIVE_TURN).
 *   - `order` the queued ids, in order (a list).
 *   - `items` id -> text (a hash).
 *   - `gone`  ids that left the queue by being taken or handed back, so a late
 *             edit or delete answers ALREADY_TAKEN rather than not-found.
 * Everything expires after an hour, so a turn killed by a crash or a deploy
 * leaves nothing behind for long.
 *
 * Every script runs atomically in Redis, which is what makes the rules hold
 * between instances: an add and a take cannot interleave, and ending a turn
 * removes the leftovers and the turn marker in one step, so nothing can be
 * queued into a turn that has already handed its queue back.
 *
 * Redis down never fails a turn or crashes a request: a turn simply runs
 * without a queue, and a POST answers NO_ACTIVE_TURN so the client sends the
 * message normally once the turn is over.
 */

/** The Redis call this service makes (ioredis satisfies it). */
export interface MaestroQueueRedis {
  eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

/** At most this many messages wait at once; the next is QUEUE_FULL. */
export const MAESTRO_QUEUE_LIMIT = 10;
export const MAESTRO_QUEUE_TTL_SECONDS = 60 * 60;

/** A hung Redis (ioredis queues offline commands forever) must not hang a turn. */
const REDIS_TIMEOUT_MS = 2000;

export type EnqueueOutcome =
  | 'queued'
  | 'NO_ACTIVE_TURN'
  | 'QUEUE_FULL'
  | 'ALREADY_TAKEN';

export type ItemOutcome = 'ok' | 'ALREADY_TAKEN' | 'NOT_FOUND' | 'UNAVAILABLE';

// The scripts below are constant Lua run by Redis's EVAL command (keys and
// values are passed as arguments, never interpolated); this is not JS eval.

/** KEYS turn, order, items, gone. ARGV id, text, limit, ttl. */
const ENQUEUE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 'NO_ACTIVE_TURN' end
if redis.call('HEXISTS', KEYS[3], ARGV[1]) == 1 then return 'queued' end
if redis.call('SISMEMBER', KEYS[4], ARGV[1]) == 1 then return 'ALREADY_TAKEN' end
if redis.call('LLEN', KEYS[2]) >= tonumber(ARGV[3]) then return 'QUEUE_FULL' end
redis.call('RPUSH', KEYS[2], ARGV[1])
redis.call('HSET', KEYS[3], ARGV[1], ARGV[2])
redis.call('EXPIRE', KEYS[2], ARGV[4])
redis.call('EXPIRE', KEYS[3], ARGV[4])
return 'queued'
`;

/** KEYS items, gone. ARGV id, text. */
const UPDATE_SCRIPT = `
if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
  return 'ok'
end
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1 then return 'ALREADY_TAKEN' end
return 'NOT_FOUND'
`;

/** KEYS order, items, gone. ARGV id. */
const REMOVE_SCRIPT = `
if redis.call('HDEL', KEYS[2], ARGV[1]) == 1 then
  redis.call('LREM', KEYS[1], 0, ARGV[1])
  return 'ok'
end
if redis.call('SISMEMBER', KEYS[3], ARGV[1]) == 1 then return 'ALREADY_TAKEN' end
return 'NOT_FOUND'
`;

/**
 * KEYS order, items. ARGV ttl, ids...
 * The ids given that are still queued come first, in the order given; any
 * queued id the caller did not name keeps its place after them, so a reorder
 * racing an add never drops the new message.
 */
const REORDER_SCRIPT = `
local current = redis.call('LRANGE', KEYS[1], 0, -1)
if #current == 0 then return {} end
local seen = {}
local result = {}
for i = 2, #ARGV do
  local id = ARGV[i]
  if not seen[id] and redis.call('HEXISTS', KEYS[2], id) == 1 then
    seen[id] = true
    table.insert(result, id)
  end
end
for _, id in ipairs(current) do
  if not seen[id] then
    seen[id] = true
    table.insert(result, id)
  end
end
redis.call('DEL', KEYS[1])
redis.call('RPUSH', KEYS[1], unpack(result))
redis.call('EXPIRE', KEYS[1], ARGV[1])
return result
`;

/**
 * KEYS turn, order, items, gone. ARGV turnId, ttl, end ('1' also ends the turn).
 * Only the turn that owns the queue may take from it. Returns [id, text, ...].
 */
const TAKE_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return {} end
local ids = redis.call('LRANGE', KEYS[2], 0, -1)
local out = {}
for _, id in ipairs(ids) do
  local text = redis.call('HGET', KEYS[3], id)
  if text then
    table.insert(out, id)
    table.insert(out, text)
  end
end
if #ids > 0 then
  redis.call('DEL', KEYS[2], KEYS[3])
  redis.call('SADD', KEYS[4], unpack(ids))
  redis.call('EXPIRE', KEYS[4], ARGV[2])
end
if ARGV[3] == '1' then redis.call('DEL', KEYS[1]) end
return out
`;

/**
 * KEYS turn, order, items. ARGV turnId.
 * What is queued, in order, left in place — the steering triage reads it
 * before deciding what to take. Only the owning turn sees anything.
 */
const PEEK_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return {} end
local ids = redis.call('LRANGE', KEYS[2], 0, -1)
local out = {}
for _, id in ipairs(ids) do
  local text = redis.call('HGET', KEYS[3], id)
  if text then
    table.insert(out, id)
    table.insert(out, text)
  end
end
return out
`;

/**
 * KEYS turn, order, items, gone. ARGV turnId, ttl, id, text, id, text...
 * Takes ONLY the named messages, and each only if its text is still the text
 * the caller decided on (an edit in between leaves it queued, to be judged
 * again). Everything else keeps its place. Returns [id, text, ...] taken, in
 * the order named.
 */
const TAKE_ITEMS_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return {} end
local out = {}
for i = 3, #ARGV - 1, 2 do
  local id = ARGV[i]
  local text = redis.call('HGET', KEYS[3], id)
  if text and text == ARGV[i + 1] then
    redis.call('HDEL', KEYS[3], id)
    redis.call('LREM', KEYS[2], 0, id)
    redis.call('SADD', KEYS[4], id)
    table.insert(out, id)
    table.insert(out, text)
  end
end
if #out > 0 then redis.call('EXPIRE', KEYS[4], ARGV[2]) end
return out
`;

/**
 * KEYS turn, order, items. ARGV turnId, ttl.
 * A new turn starts with an empty queue: anything left belongs to a turn
 * that died without ending (the client still holds its own copies).
 */
const OPEN_SCRIPT = `
redis.call('DEL', KEYS[2], KEYS[3])
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return 'OK'
`;

/** The scripts by name, for the spec's in-memory Redis. */
export const QUEUE_SCRIPTS = {
  enqueue: ENQUEUE_SCRIPT,
  update: UPDATE_SCRIPT,
  remove: REMOVE_SCRIPT,
  reorder: REORDER_SCRIPT,
  take: TAKE_SCRIPT,
  peek: PEEK_SCRIPT,
  takeItems: TAKE_ITEMS_SCRIPT,
  open: OPEN_SCRIPT,
} as const;

function keysOf(conversationId: string) {
  // The braces keep a conversation's keys in one hash slot on a cluster.
  const base = `maestro:queue:{${conversationId}}`;
  return {
    turn: `${base}:turn`,
    order: `${base}:order`,
    items: `${base}:items`,
    gone: `${base}:gone`,
  };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`redis timeout after ${ms} ms`)),
      ms,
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

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** [id, text, id, text, ...] -> messages, ignoring anything malformed. */
function pairsOf(raw: unknown): QueuedUserMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: QueuedUserMessage[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const id: unknown = raw[i];
    const text: unknown = raw[i + 1];
    if (typeof id === 'string' && typeof text === 'string') {
      out.push({ id, text });
    }
  }
  return out;
}

@Injectable()
export class MaestroQueueService {
  private readonly logger = new Logger(MaestroQueueService.name);

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: MaestroQueueRedis,
  ) {}

  private run(script: string, keys: string[], args: string[]) {
    return withTimeout(
      this.redis.eval(script, keys.length, ...keys, ...args),
      REDIS_TIMEOUT_MS,
    );
  }

  /** A web turn has started: messages may now be queued. False if Redis is down. */
  async open(conversationId: string, turnId: string): Promise<boolean> {
    const k = keysOf(conversationId);
    try {
      await this.run(
        OPEN_SCRIPT,
        [k.turn, k.order, k.items],
        [turnId, String(MAESTRO_QUEUE_TTL_SECONDS)],
      );
      return true;
    } catch (err) {
      this.logger.warn(`queue open failed: ${errorText(err)}`);
      return false;
    }
  }

  /** Queue one message. Redis down reads as no running turn. */
  async enqueue(
    conversationId: string,
    item: QueuedUserMessage,
  ): Promise<EnqueueOutcome> {
    const k = keysOf(conversationId);
    try {
      const out = await this.run(
        ENQUEUE_SCRIPT,
        [k.turn, k.order, k.items, k.gone],
        [
          item.id,
          item.text,
          String(MAESTRO_QUEUE_LIMIT),
          String(MAESTRO_QUEUE_TTL_SECONDS),
        ],
      );
      return out === 'queued' || out === 'QUEUE_FULL' || out === 'ALREADY_TAKEN'
        ? out
        : 'NO_ACTIVE_TURN';
    } catch (err) {
      this.logger.warn(`queue add failed: ${errorText(err)}`);
      return 'NO_ACTIVE_TURN';
    }
  }

  async update(
    conversationId: string,
    id: string,
    text: string,
  ): Promise<ItemOutcome> {
    const k = keysOf(conversationId);
    try {
      return this.itemOutcome(
        await this.run(UPDATE_SCRIPT, [k.items, k.gone], [id, text]),
      );
    } catch (err) {
      this.logger.warn(`queue edit failed: ${errorText(err)}`);
      return 'UNAVAILABLE';
    }
  }

  async remove(conversationId: string, id: string): Promise<ItemOutcome> {
    const k = keysOf(conversationId);
    try {
      return this.itemOutcome(
        await this.run(REMOVE_SCRIPT, [k.order, k.items, k.gone], [id]),
      );
    } catch (err) {
      this.logger.warn(`queue delete failed: ${errorText(err)}`);
      return 'UNAVAILABLE';
    }
  }

  /** The new order, or null when Redis could not be reached. */
  async reorder(
    conversationId: string,
    ids: string[],
  ): Promise<string[] | null> {
    const k = keysOf(conversationId);
    try {
      const out = await this.run(
        REORDER_SCRIPT,
        [k.order, k.items],
        [String(MAESTRO_QUEUE_TTL_SECONDS), ...ids],
      );
      return Array.isArray(out)
        ? out.filter((id): id is string => typeof id === 'string')
        : [];
    } catch (err) {
      this.logger.warn(`queue reorder failed: ${errorText(err)}`);
      return null;
    }
  }

  /**
   * Take everything queued, in order — the mid-turn pickup. Only the turn
   * that opened the queue gets anything. Never throws.
   */
  async take(
    conversationId: string,
    turnId: string,
  ): Promise<QueuedUserMessage[]> {
    return this.drain(conversationId, turnId, false);
  }

  /**
   * What is queued, in order, without taking it. Only the turn that opened
   * the queue sees anything. Never throws: Redis down reads as empty.
   */
  async peek(
    conversationId: string,
    turnId: string,
  ): Promise<QueuedUserMessage[]> {
    const k = keysOf(conversationId);
    try {
      return pairsOf(
        await this.run(PEEK_SCRIPT, [k.turn, k.order, k.items], [turnId]),
      );
    } catch (err) {
      this.logger.warn(`queue peek failed: ${errorText(err)}`);
      return [];
    }
  }

  /**
   * Take only these messages off the queue — each only if it is still queued
   * with exactly this text. The rest stay, in their order. Returns what was
   * taken, in the order given. Never throws.
   */
  async takeItems(
    conversationId: string,
    turnId: string,
    items: QueuedUserMessage[],
  ): Promise<QueuedUserMessage[]> {
    if (items.length === 0) return [];
    const k = keysOf(conversationId);
    try {
      return pairsOf(
        await this.run(
          TAKE_ITEMS_SCRIPT,
          [k.turn, k.order, k.items, k.gone],
          [
            turnId,
            String(MAESTRO_QUEUE_TTL_SECONDS),
            ...items.flatMap((item) => [item.id, item.text]),
          ],
        ),
      );
    } catch (err) {
      this.logger.warn(`queue take failed: ${errorText(err)}`);
      return [];
    }
  }

  /**
   * The turn is over: remove what is left and close the queue, in one step.
   * Returns the leftovers, in order, for the client to send itself.
   */
  async finish(
    conversationId: string,
    turnId: string,
  ): Promise<QueuedUserMessage[]> {
    return this.drain(conversationId, turnId, true);
  }

  private async drain(
    conversationId: string,
    turnId: string,
    end: boolean,
  ): Promise<QueuedUserMessage[]> {
    const k = keysOf(conversationId);
    try {
      return pairsOf(
        await this.run(
          TAKE_SCRIPT,
          [k.turn, k.order, k.items, k.gone],
          [turnId, String(MAESTRO_QUEUE_TTL_SECONDS), end ? '1' : '0'],
        ),
      );
    } catch (err) {
      this.logger.warn(
        `queue ${end ? 'finish' : 'take'} failed: ${errorText(err)}`,
      );
      return [];
    }
  }

  private itemOutcome(out: unknown): ItemOutcome {
    return out === 'ok' || out === 'ALREADY_TAKEN' ? out : 'NOT_FOUND';
  }
}

/**
 * The mid-turn message queue's kill switch: `MAESTRO_MESSAGE_QUEUE=off` keeps
 * every turn on the path it took before the queue existed (no queue opened, so
 * the Agent SDK runtime keeps its plain string prompt instead of streaming
 * input). Read per turn, so flipping the variable needs no code change.
 */
export function messageQueueEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.MAESTRO_MESSAGE_QUEUE?.trim().toLowerCase() !== 'off';
}
