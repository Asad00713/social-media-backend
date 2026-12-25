import {
  MAESTRO_QUEUE_LIMIT,
  MaestroQueueService,
  messageQueueEnabled,
  QUEUE_SCRIPTS,
  type MaestroQueueRedis,
} from './maestro-queue.service';

/**
 * An in-memory Redis that answers the service's six scripts.
 *
 * There is no Redis in the test run, so each script's documented behaviour is
 * modelled here, keyed by the script text the service sends. What is under
 * test is the service: which keys and arguments it sends, how it reads the
 * replies, and how it behaves when Redis is down.
 */
class FakeRedis implements MaestroQueueRedis {
  strings = new Map<string, string>();
  lists = new Map<string, string[]>();
  hashes = new Map<string, Map<string, string>>();
  sets = new Map<string, Set<string>>();
  calls: { script: string; keys: string[]; args: string[] }[] = [];
  /** Set to make every call fail, or hang forever. */
  mode: 'up' | 'down' | 'hung' = 'up';

  eval(script: string, numKeys: number, ...rest: string[]): Promise<unknown> {
    if (this.mode === 'down') return Promise.reject(new Error('ECONNREFUSED'));
    if (this.mode === 'hung') return new Promise(() => undefined);
    const keys = rest.slice(0, numKeys);
    const args = rest.slice(numKeys);
    this.calls.push({ script, keys, args });
    return Promise.resolve(this.answer(script, keys, args));
  }

  private hash(key: string) {
    let h = this.hashes.get(key);
    if (!h) this.hashes.set(key, (h = new Map()));
    return h;
  }

  private list(key: string) {
    let l = this.lists.get(key);
    if (!l) this.lists.set(key, (l = []));
    return l;
  }

  private set(key: string) {
    let s = this.sets.get(key);
    if (!s) this.sets.set(key, (s = new Set()));
    return s;
  }

  private answer(script: string, k: string[], a: string[]): unknown {
    switch (script) {
      case QUEUE_SCRIPTS.open:
        this.lists.delete(k[1]);
        this.hashes.delete(k[2]);
        this.strings.set(k[0], a[0]);
        return 'OK';
      case QUEUE_SCRIPTS.enqueue: {
        const [turn, order, items, gone] = k;
        const [id, text, limit] = a;
        if (!this.strings.has(turn)) return 'NO_ACTIVE_TURN';
        if (this.hash(items).has(id)) return 'queued';
        if (this.set(gone).has(id)) return 'ALREADY_TAKEN';
        if (this.list(order).length >= Number(limit)) return 'QUEUE_FULL';
        this.list(order).push(id);
        this.hash(items).set(id, text);
        return 'queued';
      }
      case QUEUE_SCRIPTS.update: {
        const [items, gone] = k;
        if (this.hash(items).has(a[0])) {
          this.hash(items).set(a[0], a[1]);
          return 'ok';
        }
        return this.set(gone).has(a[0]) ? 'ALREADY_TAKEN' : 'NOT_FOUND';
      }
      case QUEUE_SCRIPTS.remove: {
        const [order, items, gone] = k;
        if (this.hash(items).delete(a[0])) {
          this.lists.set(
            order,
            this.list(order).filter((id) => id !== a[0]),
          );
          return 'ok';
        }
        return this.set(gone).has(a[0]) ? 'ALREADY_TAKEN' : 'NOT_FOUND';
      }
      case QUEUE_SCRIPTS.reorder: {
        const [order, items] = k;
        const current = this.list(order);
        if (current.length === 0) return [];
        const result: string[] = [];
        for (const id of a.slice(1)) {
          if (!result.includes(id) && this.hash(items).has(id)) result.push(id);
        }
        for (const id of current) if (!result.includes(id)) result.push(id);
        this.lists.set(order, result);
        return result;
      }
      case QUEUE_SCRIPTS.take: {
        const [turn, order, items, gone] = k;
        const [turnId, , end] = a;
        if (this.strings.get(turn) !== turnId) return [];
        const out: string[] = [];
        for (const id of this.list(order)) {
          const text = this.hash(items).get(id);
          if (text !== undefined) out.push(id, text);
          this.set(gone).add(id);
        }
        this.lists.delete(order);
        this.hashes.delete(items);
        if (end === '1') this.strings.delete(turn);
        return out;
      }
      case QUEUE_SCRIPTS.peek: {
        const [turn, order, items] = k;
        if (this.strings.get(turn) !== a[0]) return [];
        const out: string[] = [];
        for (const id of this.list(order)) {
          const text = this.hash(items).get(id);
          if (text !== undefined) out.push(id, text);
        }
        return out;
      }
      case QUEUE_SCRIPTS.takeItems: {
        const [turn, order, items, gone] = k;
        if (this.strings.get(turn) !== a[0]) return [];
        const out: string[] = [];
        for (let i = 2; i + 1 < a.length; i += 2) {
          const [wanted, text] = [a[i], a[i + 1]];
          if (this.hash(items).get(wanted) !== text) continue;
          this.hash(items).delete(wanted);
          this.lists.set(
            order,
            this.list(order).filter((x) => x !== wanted),
          );
          this.set(gone).add(wanted);
          out.push(wanted, text);
        }
        return out;
      }
      default:
        throw new Error('unknown script');
    }
  }
}

const CONV = 'conv-1';
const TURN = 'turn-1';
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function setup() {
  const redis = new FakeRedis();
  const service = new MaestroQueueService(redis);
  return { redis, service };
}

describe('MaestroQueueService', () => {
  describe('with no turn running', () => {
    it('refuses to queue: the client sends it normally instead', async () => {
      const { service } = setup();
      await expect(
        service.enqueue(CONV, { id: id(1), text: 'hi' }),
      ).resolves.toBe('NO_ACTIVE_TURN');
    });

    it('refuses once the turn has finished', async () => {
      const { service } = setup();
      await service.open(CONV, TURN);
      await service.finish(CONV, TURN);
      await expect(
        service.enqueue(CONV, { id: id(1), text: 'late' }),
      ).resolves.toBe('NO_ACTIVE_TURN');
    });
  });

  describe('while a turn runs', () => {
    it('queues up to the limit and refuses the next one', async () => {
      const { service } = setup();
      await service.open(CONV, TURN);
      for (let n = 1; n <= MAESTRO_QUEUE_LIMIT; n++) {
        await expect(
          service.enqueue(CONV, { id: id(n), text: `m${n}` }),
        ).resolves.toBe('queued');
      }
      await expect(
        service.enqueue(CONV, { id: id(99), text: 'one too many' }),
      ).resolves.toBe('QUEUE_FULL');
      // The refused one is not in the queue: a take yields exactly ten.
      expect(await service.take(CONV, TURN)).toHaveLength(MAESTRO_QUEUE_LIMIT);
    });

    it('takes everything, in order, exactly once', async () => {
      const { service } = setup();
      await service.open(CONV, TURN);
      await service.enqueue(CONV, { id: id(1), text: 'first' });
      await service.enqueue(CONV, { id: id(2), text: 'second' });

      await expect(service.take(CONV, TURN)).resolves.toEqual([
        { id: id(1), text: 'first' },
        { id: id(2), text: 'second' },
      ]);
      await expect(service.take(CONV, TURN)).resolves.toEqual([]);
    });

    it('a taken message can no longer be edited or deleted', async () => {
      const { service } = setup();
      await service.open(CONV, TURN);
      await service.enqueue(CONV, { id: id(1), text: 'first' });
      await service.take(CONV, TURN);

      await expect(service.update(CONV, id(1), 'edited')).resolves.toBe(
        'ALREADY_TAKEN',
      );
      await expect(service.remove(CONV, id(1))).resolves.toBe('ALREADY_TAKEN');
      // And the same id cannot be queued a second time.
      await expect(
        service.enqueue(CONV, { id: id(1), text: 'again' }),
      ).resolves.toBe('ALREADY_TAKEN');
    });

    it('edits and deletes a waiting message; an unknown id is not found', async () => {
      const { service } = setup();
      await service.open(CONV, TURN);
      await service.enqueue(CONV, { id: id(1), text: 'first' });
      await service.enqueue(CONV, { id: id(2), text: 'second' });

      await expect(service.update(CONV, id(1), 'edited')).resolves.toBe('ok');
      await expect(service.remove(CONV, id(2))).resolves.toBe('ok');
      await expect(service.update(CONV, id(7), 'x')).resolves.toBe('NOT_FOUND');
      await expect(service.take(CONV, TURN)).resolves.toEqual([
        { id: id(1), text: 'edited' },
      ]);
    });

    it('a retried POST with the same id is queued once', async () => {
      const { service } = setup();
      await service.open(CONV, TURN);
      await service.enqueue(CONV, { id: id(1), text: 'hi' });
      await service.enqueue(CONV, { id: id(1), text: 'hi' });
      expect(await service.take(CONV, TURN)).toHaveLength(1);
    });

    it('only the turn that opened the queue can take from it', async () => {
      const { service } = setup();
      await service.open(CONV, TURN);
      await service.enqueue(CONV, { id: id(1), text: 'mine' });

      await expect(service.take(CONV, 'other-turn')).resolves.toEqual([]);
      await expect(service.finish(CONV, 'other-turn')).resolves.toEqual([]);
      // Still there for the turn that owns it.
      await expect(service.take(CONV, TURN)).resolves.toHaveLength(1);
    });

    it('a new turn starts with an empty queue', async () => {
      const { service } = setup();
      await service.open(CONV, 'dead-turn');
      await service.enqueue(CONV, { id: id(1), text: 'stale' });
      await service.open(CONV, TURN);
      await expect(service.take(CONV, TURN)).resolves.toEqual([]);
    });
  });

  describe('peek and takeItems (the steering triage)', () => {
    it('peek reads the queue in order and leaves it in place', async () => {
      const { service } = setup();
      await service.open(CONV, TURN);
      await service.enqueue(CONV, { id: id(1), text: 'a' });
      await service.enqueue(CONV, { id: id(2), text: 'b' });
      const expected = [
        { id: id(1), text: 'a' },
        { id: id(2), text: 'b' },
      ];
      await expect(service.peek(CONV, TURN)).resolves.toEqual(expected);
      await expect(service.peek(CONV, TURN)).resolves.toEqual(expected);
      await expect(service.peek(CONV, 'other-turn')).resolves.toEqual([]);
    });

    it('takeItems takes only the named ones; the rest keep their order and come back on finish', async () => {
      const { service } = setup();
      await service.open(CONV, TURN);
      for (const [n, text] of [
        [1, 'bikes'],
        [2, 'shorter'],
        [3, 'weather'],
      ] as const) {
        await service.enqueue(CONV, { id: id(n), text });
      }

      await expect(
        service.takeItems(CONV, TURN, [{ id: id(2), text: 'shorter' }]),
      ).resolves.toEqual([{ id: id(2), text: 'shorter' }]);
      // Taken: gone for good, so a late edit says so.
      await expect(service.update(CONV, id(2), 'x')).resolves.toBe(
        'ALREADY_TAKEN',
      );
      await expect(service.finish(CONV, TURN)).resolves.toEqual([
        { id: id(1), text: 'bikes' },
        { id: id(3), text: 'weather' },
      ]);
    });

    it('takeItems leaves a message that was edited after it was judged', async () => {
      const { service } = setup();
      await service.open(CONV, TURN);
      await service.enqueue(CONV, { id: id(1), text: 'make it blue' });
      await service.update(CONV, id(1), 'show me bike images');

      await expect(
        service.takeItems(CONV, TURN, [{ id: id(1), text: 'make it blue' }]),
      ).resolves.toEqual([]);
      await expect(service.peek(CONV, TURN)).resolves.toEqual([
        { id: id(1), text: 'show me bike images' },
      ]);
    });

    it('only the owning turn can take, and Redis down takes nothing', async () => {
      const { redis, service } = setup();
      await service.open(CONV, TURN);
      await service.enqueue(CONV, { id: id(1), text: 'a' });
      await expect(
        service.takeItems(CONV, 'other-turn', [{ id: id(1), text: 'a' }]),
      ).resolves.toEqual([]);
      redis.mode = 'down';
      await expect(service.peek(CONV, TURN)).resolves.toEqual([]);
      await expect(
        service.takeItems(CONV, TURN, [{ id: id(1), text: 'a' }]),
      ).resolves.toEqual([]);
      redis.mode = 'up';
      await expect(service.peek(CONV, TURN)).resolves.toEqual([
        { id: id(1), text: 'a' },
      ]);
    });
  });

  describe('reorder', () => {
    it('applies the order given, dropping ids no longer queued', async () => {
      const { service } = setup();
      await service.open(CONV, TURN);
      await service.enqueue(CONV, { id: id(1), text: 'a' });
      await service.enqueue(CONV, { id: id(2), text: 'b' });
      await service.enqueue(CONV, { id: id(3), text: 'c' });

      await expect(
        service.reorder(CONV, [id(3), id(9), id(1), id(2)]),
      ).resolves.toEqual([id(3), id(1), id(2)]);
      expect((await service.take(CONV, TURN)).map((m) => m.text)).toEqual([
        'c',
        'a',
        'b',
      ]);
    });

    it('never drops a queued id the caller left out', async () => {
      const { service } = setup();
      await service.open(CONV, TURN);
      await service.enqueue(CONV, { id: id(1), text: 'a' });
      await service.enqueue(CONV, { id: id(2), text: 'b' });
      await expect(service.reorder(CONV, [id(2)])).resolves.toEqual([
        id(2),
        id(1),
      ]);
    });
  });

  describe('finish', () => {
    it('hands back what is left, in order, and empties the queue', async () => {
      const { service } = setup();
      await service.open(CONV, TURN);
      await service.enqueue(CONV, { id: id(1), text: 'a' });
      await service.enqueue(CONV, { id: id(2), text: 'b' });

      await expect(service.finish(CONV, TURN)).resolves.toEqual([
        { id: id(1), text: 'a' },
        { id: id(2), text: 'b' },
      ]);
      await expect(service.finish(CONV, TURN)).resolves.toEqual([]);
    });
  });

  describe('the keys and arguments it sends', () => {
    it('keeps a conversation in one hash slot and passes text as data', async () => {
      const { redis, service } = setup();
      await service.open(CONV, TURN);
      const text = "end ]] ' \" -- redis.call('FLUSHALL')";
      await service.enqueue(CONV, { id: id(1), text });

      const call = redis.calls[1];
      for (const key of call.keys) {
        expect(key.startsWith(`maestro:queue:{${CONV}}:`)).toBe(true);
      }
      // Never spliced into the script: it travels as an argument, verbatim.
      expect(call.script).not.toContain(text);
      expect(call.args).toContain(text);
      await expect(service.take(CONV, TURN)).resolves.toEqual([
        { id: id(1), text },
      ]);
    });

    it('two conversations never share a queue', async () => {
      const { service } = setup();
      await service.open('conv-a', TURN);
      await service.open('conv-b', TURN);
      await service.enqueue('conv-a', { id: id(1), text: 'for a' });
      await expect(service.take('conv-b', TURN)).resolves.toEqual([]);
      await expect(service.take('conv-a', TURN)).resolves.toHaveLength(1);
    });
  });

  describe('with Redis down', () => {
    it('never throws: no queue, and a POST reads as no running turn', async () => {
      const { redis, service } = setup();
      redis.mode = 'down';
      await expect(service.open(CONV, TURN)).resolves.toBe(false);
      await expect(
        service.enqueue(CONV, { id: id(1), text: 'hi' }),
      ).resolves.toBe('NO_ACTIVE_TURN');
      await expect(service.take(CONV, TURN)).resolves.toEqual([]);
      await expect(service.finish(CONV, TURN)).resolves.toEqual([]);
      await expect(service.update(CONV, id(1), 'x')).resolves.toBe(
        'UNAVAILABLE',
      );
      await expect(service.remove(CONV, id(1))).resolves.toBe('UNAVAILABLE');
      await expect(service.reorder(CONV, [id(1)])).resolves.toBeNull();
    });

    it('a hung Redis times out instead of hanging the turn', async () => {
      jest.useFakeTimers();
      try {
        const { redis, service } = setup();
        redis.mode = 'hung';
        const taken = service.take(CONV, TURN);
        const queued = service.enqueue(CONV, { id: id(1), text: 'hi' });
        jest.advanceTimersByTime(2500);
        await expect(taken).resolves.toEqual([]);
        await expect(queued).resolves.toBe('NO_ACTIVE_TURN');
      } finally {
        jest.useRealTimers();
      }
    });
  });
});

describe('messageQueueEnabled (kill switch)', () => {
  it('is on unless MAESTRO_MESSAGE_QUEUE is "off"', () => {
    expect(messageQueueEnabled({})).toBe(true);
    expect(messageQueueEnabled({ MAESTRO_MESSAGE_QUEUE: 'on' })).toBe(true);
    expect(messageQueueEnabled({ MAESTRO_MESSAGE_QUEUE: 'off' })).toBe(false);
    expect(messageQueueEnabled({ MAESTRO_MESSAGE_QUEUE: ' OFF ' })).toBe(false);
  });
});
