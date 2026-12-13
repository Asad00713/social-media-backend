import type { ConfigService } from '@nestjs/config';
import { FakeAgentApi } from '../../../../test/fakes/whatsapp-agent-api.fake';
import { InMemoryAgentCoordinationStore } from '../../../../test/fakes/agent-coordination.fake';
import { encrypt } from '../../../common/utils/encryption.util';
import { WhatsAppAgentApiClient } from './agent-api.client';
import {
  AgentPollerSupervisor,
  DEFAULT_POLLER_TUNING,
  isBacklog,
  pollLeaseKey,
  type AgentPollerTuning,
  type WhatsAppAgentJobData,
} from './agent-poller.supervisor';
import type { PollableAgent } from './whatsapp-agent.repository';

const KEY = 'agent-key-AAA';
const TEST_ENCRYPTION_KEY = 'a'.repeat(64);

const FAST: Partial<AgentPollerTuning> = {
  reconcileMs: 1_000_000, // specs call reconcile() themselves
  leaseTtlMs: 60_000,
  minPollIntervalMs: 15,
  pollTimeoutSec: 1,
  conflictBackoffMs: 60_000,
  backoffBaseMs: 40,
  backoffMaxMs: 400,
  backlogGraceSec: 30,
  shutdownWaitMs: 2_000,
};

async function waitFor(fn: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A client whose every poll returns at most one message (a chatty user). */
class OnePerPollClient extends WhatsAppAgentApiClient {
  override getUpdates(
    key: string,
    p: { offset?: string; limit?: number; timeout?: number },
    signal?: AbortSignal,
  ) {
    return super.getUpdates(key, { ...p, limit: 1 }, signal);
  }
}

/** In-memory stand-in for the repository: one row, real transition rules. */
class FakeRepo {
  rows = new Map<string, PollableAgent & { key: string | null }>();
  events: string[] = [];
  failures: Array<number | null> = [];
  failRecordPollTimes = 0;

  add(over: Partial<PollableAgent> = {}, key = KEY) {
    const row = {
      id: over.id ?? 'row-1',
      userId: 'user-1',
      email: 'tester@x.test',
      apiKeyEncrypted: encrypt(key),
      pollOffset: null,
      connectedAt: new Date(),
      status: 'awaiting_hello' as const,
      agentId: null,
      ...over,
      key,
    };
    this.rows.set(row.id, row);
    return row;
  }

  listPollable = jest.fn(() =>
    Promise.resolve(
      [...this.rows.values()].filter(
        (r) =>
          (r.status === 'awaiting_hello' || r.status === 'active') && r.key,
      ),
    ),
  );

  recordPoll = jest.fn(
    (id: string, p: { nextOffset?: string; agentId?: string | null }) => {
      if (this.failRecordPollTimes > 0) {
        this.failRecordPollTimes -= 1;
        return Promise.reject(new Error('db down'));
      }
      const r = this.rows.get(id);
      if (r && p.nextOffset !== undefined) r.pollOffset = p.nextOffset;
      if (r && p.agentId && !r.agentId) r.agentId = p.agentId;
      this.events.push(`offset:${p.nextOffset ?? '-'}`);
      return Promise.resolve();
    },
  );

  recordFailure = jest.fn((_id: string, code: number | null) => {
    this.failures.push(code);
    return Promise.resolve();
  });

  markBroken = jest.fn((id: string) => {
    const r = this.rows.get(id);
    if (!r || (r.status !== 'awaiting_hello' && r.status !== 'active')) {
      return Promise.resolve(null);
    }
    (r as { status: string }).status = 'broken';
    r.key = null;
    return Promise.resolve({ id, userId: r.userId });
  });
}

/** BullMQ stand-in with the dedup-key semantics the supervisor relies on. */
class FakeQueue {
  jobs: Array<{
    name: string;
    data: WhatsAppAgentJobData;
    opts: Record<string, unknown>;
  }> = [];
  dedupKeys = new Set<string>();
  deduped = 0;
  failTimes = 0;
  constructor(private readonly events: string[]) {}
  add = jest.fn(
    (
      name: string,
      data: WhatsAppAgentJobData,
      opts: Record<string, unknown>,
    ) => {
      if (this.failTimes > 0) {
        this.failTimes -= 1;
        return Promise.reject(new Error('redis down'));
      }
      const dedup = (opts.deduplication as { id: string } | undefined)?.id;
      if (dedup && this.dedupKeys.has(dedup)) {
        this.deduped += 1;
        return Promise.resolve({ id: dedup });
      }
      if (dedup) this.dedupKeys.add(dedup);
      this.jobs.push({ name, data, opts });
      this.events.push(`job:${data.message.id}`);
      return Promise.resolve({ id: opts.jobId });
    },
  );
}

describe('AgentPollerSupervisor (against the fake Agent API)', () => {
  const ORIGINAL_ENV = process.env;
  let fake: FakeAgentApi;
  let store: InMemoryAgentCoordinationStore;
  let supervisors: AgentPollerSupervisor[];

  beforeEach(async () => {
    process.env = { ...ORIGINAL_ENV, ENCRYPTION_KEY: TEST_ENCRYPTION_KEY };
    delete process.env.ROLE;
    fake = await new FakeAgentApi().start();
    fake.maxHoldMs = 40;
    store = new InMemoryAgentCoordinationStore();
    supervisors = [];
  });

  afterEach(async () => {
    for (const s of supervisors) await s.stop();
    await fake.stop();
    process.env = ORIGINAL_ENV;
  });

  function build(
    opts: {
      repo?: FakeRepo;
      tuning?: Partial<AgentPollerTuning>;
      allowed?: (email: string | null) => boolean;
      env?: Record<string, string>;
      api?: WhatsAppAgentApiClient;
    } = {},
  ) {
    const repo = opts.repo ?? new FakeRepo();
    const queue = new FakeQueue(repo.events);
    const notifier = {
      maestroBridgeDisconnected: jest.fn().mockResolvedValue(undefined),
    };
    const launch = { isEnabledFor: jest.fn(opts.allowed ?? (() => true)) };
    const config = {
      get: (k: string) => opts.env?.[k],
    } as unknown as ConfigService;
    const sup = new AgentPollerSupervisor(
      repo as never,
      opts.api ?? new WhatsAppAgentApiClient({ baseUrl: fake.baseUrl }),
      store,
      queue as never,
      notifier as never,
      launch as never,
      config,
      { ...FAST, ...opts.tuning },
    );
    supervisors.push(sup);
    return { sup, repo, queue, notifier, launch };
  }

  it('first start polls offset=0 and drops the backlog older than connected_at', async () => {
    fake.addAgent(KEY);
    const old = String(Math.floor(Date.now() / 1000) - 3600);
    fake.push(KEY, {
      id: 'wamid.old',
      timestamp: old,
      text: { body: 'last week' },
    });
    fake.push(KEY, { id: 'wamid.new', text: { body: 'hi' } });
    const t = build();
    t.repo.add();
    await t.sup.reconcile();
    await waitFor(() => t.repo.rows.get('row-1')?.pollOffset === '1002');

    expect(fake.polls()[0].query.get('offset')).toBe('0');
    expect(t.queue.jobs.map((j) => j.data.message.id)).toEqual(['wamid.new']);
  });

  it('enqueues BEFORE it stores next_offset', async () => {
    fake.addAgent(KEY);
    fake.push(KEY, { id: 'wamid.1', text: { body: 'a' } });
    fake.push(KEY, { id: 'wamid.2', text: { body: 'b' } });
    const t = build();
    t.repo.add();
    await t.sup.reconcile();
    await waitFor(() => t.repo.events.includes('offset:1002'));
    expect(t.repo.events.slice(0, 3)).toEqual([
      'job:wamid.1',
      'job:wamid.2',
      'offset:1002',
    ]);
  });

  it('a failed enqueue keeps the offset, so the message is retried, not lost', async () => {
    fake.addAgent(KEY);
    fake.push(KEY, { id: 'wamid.1', text: { body: 'a' } });
    const t = build();
    t.queue.failTimes = 1;
    t.repo.add();
    await t.sup.reconcile();
    await waitFor(() => t.repo.rows.get('row-1')?.pollOffset === '1001');
    expect(t.queue.jobs.map((j) => j.data.message.id)).toEqual(['wamid.1']);
    // Both polls asked for the same offset: the first one was never stored.
    expect(
      fake
        .polls()
        .slice(0, 2)
        .map((p) => p.query.get('offset')),
    ).toEqual(['0', '0']);
  });

  it('a crash between enqueue and storing the offset causes no duplicate turn', async () => {
    fake.addAgent(KEY);
    fake.push(KEY, { id: 'wamid.1', text: { body: 'a' } });
    const t = build();
    t.repo.failRecordPollTimes = 1;
    t.repo.add();
    await t.sup.reconcile();
    await waitFor(() => t.repo.rows.get('row-1')?.pollOffset === '1001');
    expect(t.queue.add).toHaveBeenCalledTimes(2); // re-read after the "crash"
    expect(t.queue.jobs).toHaveLength(1); // ...and deduplicated
    expect(t.queue.deduped).toBe(1);
    const opts = t.queue.jobs[0].opts;
    expect(String(opts.jobId)).not.toContain(':');
    expect(opts).toMatchObject({
      removeOnComplete: true,
      attempts: 2,
      deduplication: { id: opts.jobId },
    });
  });

  it('a 204 keeps polling the same offset', async () => {
    fake.addAgent(KEY);
    const t = build();
    t.repo.add({ pollOffset: '1000' });
    await t.sup.reconcile();
    await waitFor(() => fake.polls().length >= 3);
    expect(new Set(fake.polls().map((p) => p.query.get('offset')))).toEqual(
      new Set(['1000']),
    );
    expect(t.repo.rows.get('row-1')?.pollOffset).toBe('1000');
  });

  it('round-trips an offset past 2^53 unchanged', async () => {
    const big = 2n ** 62n + 7n;
    fake.addAgent(KEY, { firstOffset: big });
    fake.push(KEY, { id: 'wamid.1', text: { body: 'a' } });
    const t = build();
    t.repo.add({ pollOffset: big.toString() });
    await t.sup.reconcile();
    const next = (big + 1n).toString();
    await waitFor(() =>
      fake.polls().some((p) => p.query.get('offset') === next),
    );
    expect(t.repo.rows.get('row-1')?.pollOffset).toBe(next);
  });

  it('a 409 stops the loop and does not spin or reclaim during the cool-down', async () => {
    fake.addAgent(KEY);
    fake.failNext('updates', { status: 409, code: 1752041 });
    const t = build();
    t.repo.add();
    await t.sup.reconcile();
    await waitFor(() => t.sup.activeAgentIds.length === 0);
    await t.sup.reconcile();
    await pause(100);
    expect(fake.polls()).toHaveLength(1);
    expect(t.sup.activeAgentIds).toEqual([]);
    expect(store.leases.has(pollLeaseKey('row-1'))).toBe(false);
  });

  it('backs off with growing delays on 429 / 500, reusing the offset', async () => {
    fake.addAgent(KEY);
    fake.failNext('updates', { status: 500, code: 2 }, 2);
    fake.failNext('updates', { status: 429, code: 130429 });
    const t = build();
    t.repo.add({ pollOffset: '1000' });
    await t.sup.reconcile();
    await waitFor(() => fake.polls().length >= 4);
    const at = fake.polls().map((p) => p.at);
    const gaps = [at[1] - at[0], at[2] - at[1], at[3] - at[2]];
    // backoff k is in [base*2^(k-1)/2, base*2^(k-1)]: 20-40, 40-80, 80-160 ms.
    expect(gaps[2]).toBeGreaterThan(gaps[0]);
    expect(gaps[2]).toBeGreaterThanOrEqual(75);
    expect(t.repo.failures).toEqual([2, 2, 130429]);
    expect(new Set(fake.polls().map((p) => p.query.get('offset')))).toEqual(
      new Set(['1000']),
    );
  });

  it('a rejected key (400 code 100) marks the row broken and notifies exactly once', async () => {
    // No agent registered for KEY in the fake = a rotated / revoked key.
    const t = build();
    t.repo.add();
    await t.sup.reconcile();
    await waitFor(() => t.sup.activeAgentIds.length === 0);
    await t.sup.reconcile(); // broken rows are not listed: no second poll
    await pause(50);

    expect(t.repo.rows.get('row-1')?.status).toBe('broken');
    expect(t.repo.rows.get('row-1')?.key).toBeNull();
    expect(t.notifier.maestroBridgeDisconnected).toHaveBeenCalledTimes(1);
    expect(t.notifier.maestroBridgeDisconnected).toHaveBeenCalledWith(
      'user-1',
      {
        channel: 'whatsapp',
        reason: 'key_invalid',
      },
    );
    expect(fake.polls()).toHaveLength(1);
  });

  it('no notification when another path already made the row broken', async () => {
    const t = build();
    t.repo.add();
    t.repo.markBroken.mockResolvedValueOnce(null);
    await t.sup.reconcile();
    await waitFor(() => t.sup.activeAgentIds.length === 0);
    expect(t.notifier.maestroBridgeDisconnected).not.toHaveBeenCalled();
  });

  it('a 401 code 190 is a rejected key too', async () => {
    fake.addAgent(KEY);
    fake.failNext('updates', { status: 401, code: 190 });
    const t = build();
    t.repo.add();
    await t.sup.reconcile();
    await waitFor(() => t.repo.rows.get('row-1')?.status === 'broken');
    expect(t.notifier.maestroBridgeDisconnected).toHaveBeenCalledTimes(1);
  });

  it('paces poll starts at minPollIntervalMs even when every poll has messages', async () => {
    fake.addAgent(KEY);
    for (let i = 0; i < 40; i++)
      fake.push(KEY, { id: `wamid.${i}`, text: { body: 'x' } });
    // limit=100 would drain all 40 at once; make every poll return 1.
    const api = new OnePerPollClient({ baseUrl: fake.baseUrl });
    const t = build({ tuning: { minPollIntervalMs: 60 }, api });
    t.repo.add();
    await t.sup.reconcile();
    await waitFor(() => fake.polls().length >= 6);
    const at = fake.polls().map((p) => p.at);
    for (let i = 1; i < at.length; i++) {
      expect(at[i] - at[i - 1]).toBeGreaterThanOrEqual(55);
    }
  });

  it('the real pacing keeps one agent under WhatsApp’s 15 polls/min', () => {
    expect(
      60_000 / DEFAULT_POLLER_TUNING.minPollIntervalMs,
    ).toBeLessThanOrEqual(15);
    // A poll can return instantly (a chatty user), so pacing alone must hold it.
    expect(DEFAULT_POLLER_TUNING.pollTimeoutSec).toBeLessThanOrEqual(25);
  });

  it('two supervisors on one Redis: only one polls a given agent', async () => {
    fake.addAgent(KEY);
    fake.maxHoldMs = 100;
    const repo = new FakeRepo();
    repo.add();
    const a = build({ repo });
    const b = build({ repo });
    await Promise.all([a.sup.reconcile(), b.sup.reconcile()]);
    await pause(400);
    await Promise.all([a.sup.reconcile(), b.sup.reconcile()]);
    await pause(200);
    const owners = [a.sup.activeAgentIds, b.sup.activeAgentIds].filter(
      (x) => x.length,
    );
    expect(owners).toEqual([['row-1']]);
    // A second concurrent poller would have replaced a held poll (409) and
    // recorded failures; neither happened.
    expect(repo.failures).toEqual([]);
    expect(fake.replaced).toBe(0);
  });

  it('a loop whose lease is taken over stops; an expired lease is taken over', async () => {
    fake.addAgent(KEY);
    const repo = new FakeRepo();
    repo.add();
    const a = build({ repo });
    await a.sup.reconcile();
    await waitFor(() => fake.polls().length >= 1);
    // Someone else now owns the lease (A's expired while it was stalled).
    store.leases.set(pollLeaseKey('row-1'), {
      owner: 'ghost',
      expiresAt: Date.now() + 80,
    });
    await waitFor(() => a.sup.activeAgentIds.length === 0);

    const b = build({ repo });
    await b.sup.reconcile();
    expect(b.sup.activeAgentIds).toEqual([]); // ghost still holds it
    await pause(100); // ghost's lease expires
    await b.sup.reconcile();
    expect(b.sup.activeAgentIds).toEqual(['row-1']);
  });

  it('shutdown aborts the in-flight poll and releases the lease', async () => {
    fake.addAgent(KEY);
    fake.maxHoldMs = 10_000;
    const t = build({ tuning: { pollTimeoutSec: 25 } });
    t.repo.add();
    await t.sup.reconcile();
    await waitFor(() => fake.polls().length === 1);
    const started = Date.now();
    await t.sup.stop();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(t.sup.activeAgentIds).toEqual([]);
    expect(store.leases.has(pollLeaseKey('row-1'))).toBe(false);
  });

  it('ROLE=web never starts polling', () => {
    process.env.ROLE = 'web';
    const t = build();
    t.repo.add();
    t.sup.onApplicationBootstrap();
    expect(t.repo.listPollable).not.toHaveBeenCalled();
  });

  it.each(['worker', 'all', undefined])(
    'ROLE=%s starts polling',
    async (role) => {
      if (role) process.env.ROLE = role;
      const t = build();
      t.sup.onApplicationBootstrap();
      await waitFor(() => t.repo.listPollable.mock.calls.length > 0);
    },
  );

  it('MAESTRO_WA_AGENT_MAX_POLLERS=0 turns polling off', () => {
    const t = build({ env: { MAESTRO_WA_AGENT_MAX_POLLERS: '0' }, tuning: {} });
    const sup = new AgentPollerSupervisor(
      t.repo as never,
      new WhatsAppAgentApiClient({ baseUrl: fake.baseUrl }),
      store,
      t.queue as never,
      t.notifier as never,
      t.launch as never,
      { get: () => '0' } as unknown as ConfigService,
    );
    supervisors.push(sup);
    sup.start();
    expect(t.repo.listPollable).not.toHaveBeenCalled();
  });

  it('caps the agents one process polls at maxPollers', async () => {
    fake.addAgent('k1');
    fake.addAgent('k2');
    const repo = new FakeRepo();
    repo.add({ id: 'row-1' }, 'k1');
    repo.add({ id: 'row-2' }, 'k2');
    const t = build({ repo, tuning: { maxPollers: 1 } });
    await t.sup.reconcile();
    expect(t.sup.activeAgentIds).toHaveLength(1);
  });

  it('polls only users Maestro is open for, and stops when one is removed', async () => {
    fake.addAgent('k1');
    fake.addAgent('k2');
    const repo = new FakeRepo();
    repo.add({ id: 'row-1', email: 'tester@x.test' }, 'k1');
    repo.add({ id: 'row-2', email: 'plain@x.test' }, 'k2');
    let testers = new Set(['tester@x.test']);
    const t = build({ repo, allowed: (e) => testers.has(e ?? '') });
    await t.sup.reconcile();
    expect(t.sup.activeAgentIds).toEqual(['row-1']);

    testers = new Set();
    await t.sup.reconcile();
    await waitFor(() => t.sup.activeAgentIds.length === 0);
    expect(fake.polls('k2')).toHaveLength(0);
  });

  it('stops a loop whose row was disconnected', async () => {
    fake.addAgent(KEY);
    const t = build();
    const row = t.repo.add();
    await t.sup.reconcile();
    expect(t.sup.activeAgentIds).toEqual(['row-1']);
    (row as { status: string }).status = 'disconnected';
    await t.sup.reconcile();
    await waitFor(() => t.sup.activeAgentIds.length === 0);
  });
});

describe('isBacklog', () => {
  const connectedAt = new Date('2026-12-13T10:00:00.400Z');
  const sec = Math.floor(connectedAt.getTime() / 1000);
  it('drops a message from before the connection', () => {
    expect(isBacklog({ timestamp: String(sec - 3600) }, connectedAt, 30)).toBe(
      true,
    );
  });
  it('keeps one in the connect second (timestamps are whole seconds)', () => {
    expect(isBacklog({ timestamp: String(sec) }, connectedAt, 30)).toBe(false);
  });
  it('keeps one without a usable timestamp', () => {
    expect(isBacklog({ timestamp: 'nope' }, connectedAt, 30)).toBe(false);
  });
});
