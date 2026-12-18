import {
  applyLifecycle,
  normalizeStatus,
  type ConversationStatus,
  type LifecycleState,
  type SyncIntent,
  type ThreadFacts,
} from './lifecycle';

const t1 = new Date('2026-10-26T10:00:00.000Z');
const t2 = new Date('2026-10-26T11:00:00.000Z');
const t3 = new Date('2026-10-26T12:00:00.000Z');
const now = new Date('2026-10-26T15:00:00.000Z');

const state = (o: Partial<LifecycleState> = {}): LifecycleState => ({
  status: 'open',
  laterUntil: null,
  laterUntilReply: false,
  assigneeUserId: null,
  assignedByUserId: null,
  assignedAt: null,
  lastInboundAt: t1,
  lastOutboundAt: null,
  ...o,
});
const facts = (o: Partial<ThreadFacts> = {}): ThreadFacts => ({
  kind: 'dm',
  lastInboundAt: t1,
  lastOutboundAt: null,
  lastPlatformOutboundAt: null,
  unansweredInbound: 1,
  openLegacyInbound: 1,
  ...o,
});
const refresh: SyncIntent = { kind: 'refresh' };

describe('applyLifecycle', () => {
  it('a new thread starts open, inbound or not', () => {
    const inbound = applyLifecycle(null, facts(), refresh, now);
    const outboundOnly = applyLifecycle(
      null,
      facts({ lastInboundAt: null, lastOutboundAt: t1 }),
      refresh,
      now,
    );
    const teammateStart = applyLifecycle(
      null,
      facts({
        lastInboundAt: null,
        lastOutboundAt: t1,
        lastOutboundAuthorId: 'u1',
      }),
      { kind: 'outbound', userId: 'u1', at: t1 },
      now,
    );
    expect(inbound.next.status).toBe('open');
    expect(outboundOnly.next.status).toBe('open');
    expect(teammateStart.next.status).toBe('open');
    expect(inbound.reopened).toBe(false);
  });

  it('a newer inbound wakes a Later-until-reply', () => {
    const prev = state({ status: 'later', laterUntilReply: true });
    const r = applyLifecycle(prev, facts({ lastInboundAt: t2 }), refresh, now);
    expect(r.next).toMatchObject({
      status: 'open',
      laterUntil: null,
      laterUntilReply: false,
    });
    expect(r.reopened).toBe(true);
    expect(r.next.lastInboundAt).toEqual(t2);
  });

  it('a newer inbound leaves a time-based Later alone', () => {
    const prev = state({ status: 'later', laterUntil: t3 });
    const r = applyLifecycle(prev, facts({ lastInboundAt: t2 }), refresh, now);
    expect(r.next).toMatchObject({ status: 'later', laterUntil: t3 });
    expect(r.reopened).toBe(false);
  });

  it('the same lastInboundAt does not wake a Later-until-reply', () => {
    const prev = state({ status: 'later', laterUntilReply: true });
    const r = applyLifecycle(prev, facts(), refresh, now);
    expect(r.next.status).toBe('later');
    expect(r.reopened).toBe(false);
  });

  it('a reply on the platform changes nothing', () => {
    const r = applyLifecycle(
      state(),
      facts({
        lastOutboundAt: t2,
        lastPlatformOutboundAt: t2,
        unansweredInbound: 0,
      }),
      refresh,
      now,
    );
    expect(r.next.status).toBe('open');
    expect(r.next.lastOutboundAt).toEqual(t2);
  });

  it.each<ConversationStatus>(['open', 'later'])(
    'a teammate send changes nothing (%s)',
    (status) => {
      const prev = state({
        status,
        laterUntil: status === 'later' ? t3 : null,
      });
      const r = applyLifecycle(
        prev,
        facts({ lastOutboundAt: t2, unansweredInbound: 0 }),
        { kind: 'outbound', userId: 'u1', at: t2 },
        now,
      );
      expect(r.next.status).toBe(status);
      expect(r.next.lastOutboundAt).toEqual(t2);
    },
  );

  it('manual open clears Later', () => {
    const prev = state({
      status: 'later',
      laterUntil: t3,
      laterUntilReply: true,
    });
    const r = applyLifecycle(
      prev,
      facts(),
      { kind: 'manual', userId: 'u1', status: 'open' },
      now,
    );
    expect(r.next).toMatchObject({
      status: 'open',
      laterUntil: null,
      laterUntilReply: false,
    });
  });

  it('manual later sets its until fields', () => {
    const timed = applyLifecycle(
      state(),
      facts(),
      { kind: 'manual', userId: 'u1', status: 'later', laterUntil: t3 },
      now,
    );
    expect(timed.next).toMatchObject({
      status: 'later',
      laterUntil: t3,
      laterUntilReply: false,
    });
    const untilReply = applyLifecycle(
      state(),
      facts(),
      {
        kind: 'manual',
        userId: 'u1',
        status: 'later',
        laterUntil: null,
        laterUntilReply: true,
      },
      now,
    );
    expect(untilReply.next).toMatchObject({
      status: 'later',
      laterUntil: null,
      laterUntilReply: true,
    });
  });

  it('wake returns Later to open only for the same laterUntil', () => {
    const prev = state({ status: 'later', laterUntil: t3 });
    const woke = applyLifecycle(
      prev,
      facts(),
      { kind: 'wake', laterUntil: new Date(t3.getTime()) },
      now,
    );
    expect(woke.next).toMatchObject({ status: 'open', laterUntil: null });
    const moved = applyLifecycle(
      prev,
      facts(),
      { kind: 'wake', laterUntil: t2 },
      now,
    );
    expect(moved.next).toMatchObject({ status: 'later', laterUntil: t3 });
  });

  it('assignment is unchanged', () => {
    const set = applyLifecycle(
      state(),
      facts(),
      { kind: 'manual', userId: 'u1', assignee: { userId: 'u2' } },
      now,
    );
    expect(set.next).toMatchObject({
      status: 'open',
      assigneeUserId: 'u2',
      assignedByUserId: 'u1',
      assignedAt: now,
    });
    const cleared = applyLifecycle(
      set.next,
      facts(),
      { kind: 'manual', userId: 'u1', assignee: { userId: null } },
      now,
    );
    expect(cleared.next).toMatchObject({
      status: 'open',
      assigneeUserId: null,
      assignedByUserId: null,
      assignedAt: null,
    });
  });

  it('a legacy prev status is treated as open', () => {
    for (const legacy of ['done', 'to_reply']) {
      const prev = state({ status: legacy as ConversationStatus });
      const r = applyLifecycle(prev, facts(), refresh, now);
      expect(r.next.status).toBe('open');
    }
  });
});

describe('normalizeStatus', () => {
  it('reads legacy values as open', () => {
    expect(normalizeStatus('to_reply')).toBe('open');
    expect(normalizeStatus('done')).toBe('open');
    expect(normalizeStatus(null)).toBe('open');
    expect(normalizeStatus(undefined)).toBe('open');
    expect(normalizeStatus('open')).toBe('open');
    expect(normalizeStatus('later')).toBe('later');
  });
});
