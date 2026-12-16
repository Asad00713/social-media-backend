import { Logger } from '@nestjs/common';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type {
  ParsedCategoryEvent,
  ParsedComponentsEvent,
  ParsedQualityEvent,
  ParsedTemplateEvent,
} from '../channels/services/whatsapp-template.util';
import type { WhatsAppTemplateComponent } from '../drizzle/schema/whatsapp-templates.schema';
import { GOLDEN_TEMPLATES } from './spec/__fixtures__/golden-templates';
import {
  TemplateWebhooksService,
  applyComponentsUpdate,
} from './template-webhooks.service';

// The db, events, names and notifier are all mocks. Both fetches are stubbed
// so a stray call fails loudly; the last case proves neither was called.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));
const originalFetch = global.fetch;
beforeAll(() => {
  global.fetch = jest
    .fn()
    .mockRejectedValue(new Error('fetch is stubbed in this spec')) as never;
});
afterAll(() => {
  global.fetch = originalFetch;
});
afterEach(() => jest.restoreAllMocks());

const WABA = 'waba-1';
const DAY_MS = 24 * 60 * 60 * 1000;

const golden = (id: string) => {
  const g = GOLDEN_TEMPLATES.find((x) => x.id === id);
  if (!g) throw new Error(`no golden ${id}`);
  return g;
};

type Row = Record<string, any>;

interface Update {
  inTx: boolean;
  set: Record<string, any>;
  where?: SQL;
}

interface LockedRead {
  inTx: boolean;
  mode: string;
  where?: SQL;
}

/**
 * A db whose selects answer from a queue (in call order) and whose updates
 * are recorded with whether they ran in a transaction. `returning` answers
 * from `returningQueue` (default: one row, i.e. the write landed).
 *
 * A `.for(...)` read is a locked re-read of one row: it is recorded in
 * `lockedReads` and answers with `lockedRows[id]` when given (`null` = the
 * row no longer matches), else with the row of that id as the plain read
 * returned it. It never consumes the `selects` queue.
 */
function stubDb(
  selects: Row[][],
  returningQueue: Row[][] = [],
  lockedRows: Record<string, Row | null> = {},
) {
  const updates: Update[] = [];
  const selectWhere: SQL[] = [];
  const lockedReads: LockedRead[] = [];
  const timeline: string[] = [];
  const seen = new Map<string, Row>();
  let inTx = false;

  const lockedAnswer = (w: SQL | undefined): Row[] => {
    const params = w ? new PgDialect().sqlToQuery(w).params : [];
    for (const p of params) {
      if (typeof p !== 'string') continue;
      if (p in lockedRows) {
        const row = lockedRows[p];
        return row === null ? [] : [row];
      }
      const row = seen.get(p);
      if (row) return [row];
    }
    return [];
  };

  const select = jest.fn(() => {
    const chain: Record<string, unknown> = {};
    let where: SQL | undefined;
    let lock: LockedRead | undefined;
    chain.from = () => chain;
    chain.where = (w: SQL) => {
      where = w;
      return chain;
    };
    chain.for = (mode: string) => {
      lock = { inTx, mode, where };
      lockedReads.push(lock);
      return chain;
    };
    chain.then = (
      resolve: (v: Row[]) => unknown,
      reject: (e: unknown) => unknown,
    ) => {
      if (lock) return resolve(lockedAnswer(where));
      if (where) selectWhere.push(where);
      const next = selects.shift();
      if (next === undefined) return reject(new Error('unexpected select'));
      for (const row of next) seen.set(row.id as string, row);
      return resolve(next);
    };
    return chain;
  });

  const update = jest.fn(() => {
    const op: Update = { inTx, set: {} };
    updates.push(op);
    let returning = false;
    const chain: Record<string, unknown> = {
      set(v: Record<string, any>) {
        op.set = v;
        return chain;
      },
      where(w: SQL) {
        op.where = w;
        return chain;
      },
      returning() {
        returning = true;
        return chain;
      },
      then(resolve: (v: unknown) => unknown) {
        return resolve(
          returning ? (returningQueue.shift() ?? [{ id: 'x' }]) : undefined,
        );
      },
    };
    return chain;
  });

  const transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
    inTx = true;
    try {
      const out = await fn({ update, select });
      timeline.push('commit');
      return out;
    } finally {
      inTx = false;
    }
  });

  return {
    db: { select, update, transaction },
    updates,
    selectWhere,
    lockedReads,
    timeline,
  };
}

function build(
  selects: Row[][],
  returningQueue: Row[][] = [],
  lockedRows: Record<string, Row | null> = {},
) {
  const stub = stubDb(selects, returningQueue, lockedRows);
  const events = { record: jest.fn().mockResolvedValue(undefined) };
  const names = { addLock: jest.fn().mockResolvedValue(undefined) };
  const notifier = {
    notify: jest.fn<Promise<void>, [Row, string, unknown?]>(() => {
      stub.timeline.push('notify');
      return Promise.resolve();
    }),
  };
  const service = new TemplateWebhooksService(
    stub.db as never,
    events as never,
    names as never,
    notifier as never,
  );
  return { ...stub, service, events, names, notifier };
}

/** A stored row of the mirror. */
function stored(over: Row = {}): Row {
  return {
    id: 'r1',
    workspaceId: 'ws-1',
    wabaId: WABA,
    channelId: 4,
    metaTemplateId: '9',
    name: 'weekend_box',
    language: 'en_US',
    category: 'MARKETING',
    requestedCategory: 'MARKETING',
    previousCategory: null,
    categoryChangedAt: null,
    pendingCategory: null,
    pendingCategoryAt: null,
    status: 'PENDING',
    qualityScore: null,
    firstApprovedAt: null,
    parameterFormat: 'POSITIONAL',
    ttlSeconds: null,
    components: [],
    spec: null,
    ...over,
  };
}

const status = (
  over: Partial<ParsedTemplateEvent> = {},
): ParsedTemplateEvent => ({
  wabaId: WABA,
  metaTemplateId: '9',
  name: 'weekend_box',
  language: 'en_US',
  status: 'APPROVED',
  ...over,
});

const sqlOf = (w: SQL | undefined) =>
  w ? new PgDialect().sqlToQuery(w).sql : '';
const quiet = () => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  jest.spyOn(Logger.prototype, 'error').mockImplementation();
  jest.spyOn(Logger.prototype, 'debug').mockImplementation();
};

describe('TemplateWebhooksService · status', () => {
  it('fans a status update out to every workspace row of that template', async () => {
    const t = build([
      [
        stored({ id: 'r1', workspaceId: 'ws-1' }),
        stored({ id: 'r2', workspaceId: 'ws-2', channelId: 8 }),
      ],
    ]);
    await t.service.applyStatus([status()]);

    // Found by (waba, meta id) in every workspace: the only workspace in
    // the WHERE is the adoption's own-workspace guard.
    const where = sqlOf(t.selectWhere[0]);
    expect(where).toContain('"waba_id" = $1');
    expect(where).toContain('"meta_template_id" = $2');
    expect(where).not.toMatch(/"workspace_id" = \$/);

    expect(t.updates).toHaveLength(2);
    expect(t.updates.every((u) => u.inTx)).toBe(true);
    expect(t.updates.map((u) => u.set.status)).toEqual([
      'APPROVED',
      'APPROVED',
    ]);
    expect(t.events.record.mock.calls.map((c) => c[1])).toEqual([
      expect.objectContaining({
        type: 'status_changed',
        templateId: 'r1',
        workspaceId: 'ws-1',
        fromStatus: 'PENDING',
        toStatus: 'APPROVED',
        actorUserId: null,
      }),
      expect.objectContaining({ templateId: 'r2', workspaceId: 'ws-2' }),
    ]);
    expect(t.notifier.notify).toHaveBeenCalledTimes(2);
    expect(t.notifier.notify.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      [expect.objectContaining({ id: 'r1', status: 'APPROVED' }), 'APPROVED'],
      [expect.objectContaining({ id: 'r2', status: 'APPROVED' }), 'APPROVED'],
    ]);
  });

  it('adopts a SUBMITTING row when no meta id matches yet', async () => {
    const t = build([
      [stored({ id: 's1', metaTemplateId: null, status: 'SUBMITTING' })],
    ]);
    await t.service.applyStatus([status({ status: 'PENDING' })]);

    const adoptWhere = sqlOf(t.selectWhere[0]);
    expect(adoptWhere).toContain('"name" = ');
    expect(adoptWhere).toContain('"language" = ');
    expect(adoptWhere).toContain('"status" = ');
    expect(adoptWhere).toContain('"meta_template_id" is null');
    // One adoption per workspace: only where that workspace has no row of
    // the Meta id yet.
    expect(adoptWhere).toMatch(/NOT EXISTS/);
    expect(adoptWhere).toContain(
      'own.workspace_id = "whatsapp_message_templates"."workspace_id"',
    );

    expect(t.updates).toHaveLength(1);
    expect(t.updates[0].set).toMatchObject({
      metaTemplateId: '9',
      status: 'PENDING',
    });
    // The submit's own answer may have landed since the read.
    expect(sqlOf(t.updates[0].where)).toContain('"meta_template_id" is null');
    expect(t.events.record.mock.calls[0][1]).toMatchObject({
      templateId: 's1',
      fromStatus: 'SUBMITTING',
      toStatus: 'PENDING',
    });
    expect(t.notifier.notify).not.toHaveBeenCalled();
  });

  it('an adoption that lost the race to the submit answer writes no event and rings no bell', async () => {
    const t = build(
      [[stored({ id: 's1', metaTemplateId: null, status: 'SUBMITTING' })]],
      [[]],
    );
    await t.service.applyStatus([status({ status: 'APPROVED' })]);
    expect(t.events.record).not.toHaveBeenCalled();
    expect(t.notifier.notify).not.toHaveBeenCalled();
  });

  it('a workspace without the Meta id adopts its own row while another workspace updates its known row', async () => {
    const t = build([
      [
        stored({ id: 'r1', workspaceId: 'ws-1' }),
        stored({
          id: 's2',
          workspaceId: 'ws-2',
          metaTemplateId: null,
          status: 'SUBMITTING',
        }),
      ],
    ]);
    await t.service.applyStatus([status({ status: 'APPROVED' })]);
    expect(t.updates).toHaveLength(2);
    // The known row keeps its id; only the SUBMITTING row is adopted.
    expect(t.updates[0].set).not.toHaveProperty('metaTemplateId');
    expect(t.updates[1].set).toMatchObject({ metaTemplateId: '9' });
    expect(sqlOf(t.updates[1].where)).toContain('"meta_template_id" is null');
  });

  it('duplicate delivery of APPROVED notifies once', async () => {
    const t = build([[stored({ status: 'PENDING' })]]);
    await t.service.applyStatus([status()]);
    expect(t.notifier.notify).toHaveBeenCalledTimes(1);

    const again = build([
      [stored({ status: 'APPROVED', firstApprovedAt: new Date() })],
    ]);
    await again.service.applyStatus([status()]);
    expect(again.notifier.notify).not.toHaveBeenCalled();
    expect(again.events.record).not.toHaveBeenCalled();
  });

  it('maps pause, disable and rejection info onto the row', async () => {
    const paused = build([[stored({ status: 'APPROVED' })]]);
    await paused.service.applyStatus([
      status({ status: 'PAUSED', otherInfoTitle: 'SECOND_PAUSE' }),
    ]);
    expect(paused.updates[0].set.pauseReason).toBe('SECOND_PAUSE');
    expect(paused.updates[0].set.pausedUntil).toBeInstanceOf(Date);

    // UNPAUSE / DISABLED titles are not pause reasons.
    const other = build([[stored({ status: 'APPROVED' })]]);
    await other.service.applyStatus([
      status({ status: 'PAUSED', otherInfoTitle: 'UNPAUSE' }),
    ]);
    expect(other.updates[0].set).not.toHaveProperty('pauseReason');

    const disabled = build([[stored({ status: 'PAUSED' })]]);
    await disabled.service.applyStatus([
      status({ status: 'DISABLED', disableDate: 1765800000 }),
    ]);
    expect(disabled.updates[0].set.disabledAt).toEqual(
      new Date(1765800000 * 1000),
    );

    const rejected = build([[stored()]]);
    await rejected.service.applyStatus([
      status({
        status: 'REJECTED',
        reason: 'INVALID_FORMAT',
        rejectionInfo: { reason: 'Too short', recommendation: null },
      }),
    ]);
    expect(rejected.updates[0].set).toMatchObject({
      rejectionReason: 'INVALID_FORMAT',
      rejectionInfo: { reason: 'Too short', recommendation: null },
    });
  });

  it('a delete of an ever-approved row locks its name for 30 days, in the transaction', async () => {
    const t = build([
      [stored({ status: 'APPROVED', firstApprovedAt: new Date(0) })],
    ]);
    const before = Date.now();
    await t.service.applyStatus([status({ status: 'DELETED' })]);
    expect(t.names.addLock).toHaveBeenCalledTimes(1);
    const [exec, lock] = t.names.addLock.mock.calls[0] as [unknown, Row];
    expect(exec).not.toBe(t.db);
    expect(lock).toMatchObject({
      wabaId: WABA,
      name: 'weekend_box',
      language: 'en_US',
      source: 'deleted_elsewhere',
    });
    expect((lock.lockedUntil as Date).getTime()).toBeGreaterThanOrEqual(
      before + 30 * DAY_MS,
    );
  });

  it('an unknown template is a logged no-op', async () => {
    quiet();
    const t = build([[], []]);
    await expect(t.service.applyStatus([status()])).resolves.toBeUndefined();
    expect(t.updates).toHaveLength(0);
    expect(t.events.record).not.toHaveBeenCalled();
    expect(t.notifier.notify).not.toHaveBeenCalled();
  });

  it('notifies after the commit, never inside the transaction', async () => {
    const t = build([[stored()]]);
    await t.service.applyStatus([status()]);
    expect(t.timeline).toEqual(['commit', 'notify']);
  });

  it('reads each row FOR UPDATE inside its transaction, before writing it', async () => {
    const t = build([[stored({ id: 'r1' }), stored({ id: 'r2' })]]);
    await t.service.applyStatus([status()]);
    expect(t.lockedReads).toHaveLength(2);
    expect(t.lockedReads.every((r) => r.inTx && r.mode === 'update')).toBe(
      true,
    );
    const where = sqlOf(t.lockedReads[0].where);
    expect(where).toContain('"id" = $1');
    expect(new PgDialect().sqlToQuery(t.lockedReads[0].where!).params).toEqual([
      'r1',
    ]);
  });

  it('plans from the locked row: a move another delivery committed first is not recorded or rung again', async () => {
    // The plain read saw PENDING; by the time the lock is held, a concurrent
    // delivery (or a sync) has committed APPROVED.
    const t = build([[stored({ status: 'PENDING' })]], [], {
      r1: stored({ status: 'APPROVED', firstApprovedAt: new Date(0) }),
    });
    await t.service.applyStatus([status({ status: 'APPROVED' })]);
    expect(t.events.record).not.toHaveBeenCalled();
    expect(t.notifier.notify).not.toHaveBeenCalled();
    // firstApprovedAt comes from the locked row, so it is not rewritten.
    expect(t.updates[0].set).not.toHaveProperty('firstApprovedAt');
  });

  it('an adoption re-reads the SUBMITTING row under lock; gone by then = nothing written', async () => {
    const t = build(
      [[stored({ id: 's1', metaTemplateId: null, status: 'SUBMITTING' })]],
      [],
      { s1: null },
    );
    await t.service.applyStatus([status({ status: 'PENDING' })]);
    const where = sqlOf(t.lockedReads[0].where);
    expect(t.lockedReads[0]).toMatchObject({ inTx: true, mode: 'update' });
    expect(where).toContain('"status" = ');
    expect(where).toContain('"meta_template_id" is null');
    expect(t.updates).toHaveLength(0);
    expect(t.events.record).not.toHaveBeenCalled();
    expect(t.notifier.notify).not.toHaveBeenCalled();
  });

  it('one failing row does not stop the next', async () => {
    quiet();
    const t = build([[stored({ id: 'r1' }), stored({ id: 'r2' })]]);
    t.events.record.mockRejectedValueOnce(new Error('boom'));
    await t.service.applyStatus([status()]);
    expect(t.events.record).toHaveBeenCalledTimes(2);
    // r1's transaction failed: only r2 rings.
    expect(t.notifier.notify).toHaveBeenCalledTimes(1);
    expect(t.notifier.notify.mock.calls[0][0]).toMatchObject({
      id: 'r2',
    });
  });
});

describe('TemplateWebhooksService · quality', () => {
  const quality = (
    over: Partial<ParsedQualityEvent> = {},
  ): ParsedQualityEvent => ({
    wabaId: WABA,
    metaTemplateId: '9',
    name: 'weekend_box',
    language: 'en_US',
    previous: 'GREEN',
    next: 'YELLOW',
    ...over,
  });

  it('quality change records an event without notifying', async () => {
    const t = build([
      [
        stored({ qualityScore: 'GREEN' }),
        stored({ id: 'r2', workspaceId: 'ws-2', qualityScore: 'GREEN' }),
      ],
    ]);
    await t.service.applyQuality([quality()]);
    expect(t.updates.map((u) => u.set.qualityScore)).toEqual([
      'YELLOW',
      'YELLOW',
    ]);
    expect(t.updates[0].set.qualityUpdatedAt).toBeInstanceOf(Date);
    expect(t.events.record.mock.calls.map((c) => c[1])).toEqual([
      expect.objectContaining({
        type: 'quality_changed',
        templateId: 'r1',
        workspaceId: 'ws-1',
        data: { previousQuality: 'GREEN', newQuality: 'YELLOW' },
      }),
      expect.objectContaining({ templateId: 'r2', workspaceId: 'ws-2' }),
    ]);
    expect(t.notifier.notify).not.toHaveBeenCalled();
  });

  it('an unchanged quality refreshes the time but records no event', async () => {
    const t = build([[stored({ qualityScore: 'YELLOW' })]]);
    await t.service.applyQuality([quality()]);
    expect(t.updates).toHaveLength(1);
    expect(t.events.record).not.toHaveBeenCalled();
  });

  it('reads each row FOR UPDATE in its transaction; a change a concurrent delivery recorded first is not recorded again', async () => {
    // The plain read saw GREEN; by the time the lock is held, another
    // delivery of the same YELLOW has committed.
    const t = build([[stored({ qualityScore: 'GREEN' })]], [], {
      r1: stored({ qualityScore: 'YELLOW' }),
    });
    await t.service.applyQuality([quality()]);
    expect(t.lockedReads).toHaveLength(1);
    expect(t.lockedReads[0]).toMatchObject({ inTx: true, mode: 'update' });
    expect(sqlOf(t.lockedReads[0].where)).toContain('"id" = $1');
    expect(t.updates).toHaveLength(1);
    expect(t.updates[0].inTx).toBe(true);
    expect(t.events.record).not.toHaveBeenCalled();
  });

  it('a row gone by the time the lock is held writes nothing', async () => {
    const t = build([[stored({ qualityScore: 'GREEN' })]], [], { r1: null });
    await t.service.applyQuality([quality()]);
    expect(t.updates).toHaveLength(0);
    expect(t.events.record).not.toHaveBeenCalled();
  });
});

describe('TemplateWebhooksService · category', () => {
  const completed: ParsedCategoryEvent = {
    kind: 'completed',
    wabaId: WABA,
    metaTemplateId: '9',
    name: 'weekend_box',
    language: 'en_US',
    previousCategory: 'UTILITY',
    newCategory: 'MARKETING',
  };

  it('completed recategorisation moves the category and notifies RECATEGORISED', async () => {
    const t = build([
      [
        stored({
          category: 'UTILITY',
          status: 'APPROVED',
          pendingCategory: 'MARKETING',
          pendingCategoryAt: new Date(),
        }),
      ],
    ]);
    await t.service.applyCategory([completed]);
    expect(t.updates).toHaveLength(1);
    expect(t.updates[0].inTx).toBe(true);
    expect(t.updates[0].set).toMatchObject({
      previousCategory: 'UTILITY',
      category: 'MARKETING',
      pendingCategory: null,
      pendingCategoryAt: null,
    });
    expect(t.updates[0].set.categoryChangedAt).toBeInstanceOf(Date);
    expect(t.events.record.mock.calls[0][1]).toMatchObject({
      type: 'category_changed',
      templateId: 'r1',
      workspaceId: 'ws-1',
      data: { previousCategory: 'UTILITY', newCategory: 'MARKETING' },
    });
    expect(t.notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'r1', category: 'MARKETING' }),
      'RECATEGORISED',
      { previousCategory: 'UTILITY', newCategory: 'MARKETING' },
    );
    expect(t.timeline).toEqual(['commit', 'notify']);
  });

  it('a move sync already mirrored still records and notifies; a repeated delivery does not', async () => {
    // Sync wrote category + previous_category from Meta's list first.
    const synced = build([
      [stored({ category: 'MARKETING', previousCategory: 'UTILITY' })],
    ]);
    await synced.service.applyCategory([completed]);
    expect(synced.notifier.notify).toHaveBeenCalledTimes(1);

    const repeated = build([
      [
        stored({
          category: 'MARKETING',
          previousCategory: 'UTILITY',
          categoryChangedAt: new Date(),
        }),
      ],
    ]);
    await repeated.service.applyCategory([completed]);
    expect(repeated.updates).toHaveLength(0);
    expect(repeated.events.record).not.toHaveBeenCalled();
    expect(repeated.notifier.notify).not.toHaveBeenCalled();
  });

  it('reads the row FOR UPDATE in the transaction; a move a concurrent delivery recorded first is not recorded or rung again', async () => {
    const t = build(
      [[stored({ category: 'UTILITY', status: 'APPROVED' })]],
      [],
      {
        r1: stored({
          category: 'MARKETING',
          previousCategory: 'UTILITY',
          categoryChangedAt: new Date(),
          status: 'APPROVED',
        }),
      },
    );
    await t.service.applyCategory([completed]);
    expect(t.lockedReads).toHaveLength(1);
    expect(t.lockedReads[0]).toMatchObject({ inTx: true, mode: 'update' });
    expect(sqlOf(t.lockedReads[0].where)).toContain('"id" = $1');
    expect(t.updates).toHaveLength(0);
    expect(t.events.record).not.toHaveBeenCalled();
    expect(t.notifier.notify).not.toHaveBeenCalled();
  });

  it('impending sets only the pending category and its date', async () => {
    const at = new Date('2026-12-16T12:00:00Z');
    const t = build([[stored({ category: 'UTILITY' })]]);
    await t.service.applyCategory([
      {
        kind: 'impending',
        wabaId: WABA,
        metaTemplateId: '9',
        name: 'weekend_box',
        language: 'en_US',
        correctCategory: 'MARKETING',
        at,
      },
    ]);
    expect(t.updates).toHaveLength(1);
    expect(t.updates[0].set).toEqual({
      pendingCategory: 'MARKETING',
      pendingCategoryAt: at,
      updatedAt: expect.any(Date),
    });
    expect(t.events.record).not.toHaveBeenCalled();
    expect(t.notifier.notify).not.toHaveBeenCalled();
  });

  it('an unknown category is ignored', async () => {
    quiet();
    const t = build([]);
    await t.service.applyCategory([
      { ...completed, newCategory: 'PROMOTIONAL' },
    ]);
    expect(t.db.select).not.toHaveBeenCalled();
  });
});

describe('TemplateWebhooksService · components', () => {
  const C1c = golden('C1c');
  const components = (
    over: Partial<ParsedComponentsEvent> = {},
  ): ParsedComponentsEvent => ({
    wabaId: WABA,
    metaTemplateId: '9',
    name: 'weekend_box',
    language: 'en_US',
    body: null,
    header: null,
    footer: null,
    buttons: null,
    ...over,
  });

  it('components update keeps the image header and its example, replaces body text', async () => {
    const NEW_BODY =
      'Hi {{1}}, the weekend box is here. Use code {{2}} at the counter.';
    const t = build([
      [
        stored({
          components: C1c.meta.components,
          spec: C1c.spec,
        }),
      ],
    ]);
    await t.service.applyComponents([
      components({
        body: NEW_BODY,
        footer: 'Reply STOP to opt out',
      }),
    ]);

    expect(t.updates).toHaveLength(1);
    const set = t.updates[0].set;
    const header = set.components.find((c: Row) => c.type === 'HEADER');
    const body = set.components.find((c: Row) => c.type === 'BODY');
    const original = (C1c.meta.components as Row[]).find(
      (c) => c.type === 'BODY',
    ) as Row;
    expect(header).toEqual((C1c.meta.components as Row[])[0]);
    expect(body.text).toBe(NEW_BODY);
    expect(body.example).toEqual(original.example);
    expect(set.spec.header).toEqual(C1c.spec?.header);
    expect(set.spec.body).toEqual({ text: NEW_BODY });
    expect(set.templateType).toBe('DEFAULT');
    expect(t.events.record.mock.calls[0][1]).toMatchObject({
      type: 'components_changed',
      templateId: 'r1',
      workspaceId: 'ws-1',
    });
    expect(t.notifier.notify).not.toHaveBeenCalled();
  });

  it('a repeated delivery that changes nothing writes nothing', async () => {
    const t = build([[stored({ components: C1c.meta.components })]]);
    await t.service.applyComponents([
      components({ footer: 'Reply STOP to opt out' }),
    ]);
    expect(t.updates).toHaveLength(0);
    expect(t.events.record).not.toHaveBeenCalled();
  });

  it('reads the row FOR UPDATE in the transaction and compares against it: a change a concurrent delivery wrote first is not recorded again', async () => {
    const NEW_FOOTER = 'Reply STOP to opt out';
    const before = (C1c.meta.components as Row[]).filter(
      (c) => c.type !== 'FOOTER',
    );
    const after = applyComponentsUpdate(
      before as WhatsAppTemplateComponent[],
      components({ footer: NEW_FOOTER }),
    );
    // The plain read has no footer; the locked row already has the new one.
    const t = build([[stored({ components: before })]], [], {
      r1: stored({ components: after }),
    });
    await t.service.applyComponents([components({ footer: NEW_FOOTER })]);
    expect(t.lockedReads).toHaveLength(1);
    expect(t.lockedReads[0]).toMatchObject({ inTx: true, mode: 'update' });
    expect(sqlOf(t.lockedReads[0].where)).toContain('"id" = $1');
    expect(t.updates).toHaveLength(0);
    expect(t.events.record).not.toHaveBeenCalled();
  });

  it('writes the change in the same transaction as the locked read', async () => {
    const t = build([[stored({ components: C1c.meta.components })]]);
    await t.service.applyComponents([components({ footer: 'New footer' })]);
    expect(t.lockedReads).toHaveLength(1);
    expect(t.updates).toHaveLength(1);
    expect(t.updates[0].inTx).toBe(true);
    expect(t.events.record).toHaveBeenCalledTimes(1);
  });

  it('a stored spec that fails the shape check falls back to the fresh parse', async () => {
    quiet();
    const t = build([
      [
        stored({
          components: C1c.meta.components,
          spec: { not: 'a spec' },
        }),
      ],
    ]);
    await t.service.applyComponents([components({ footer: 'New footer' })]);
    expect(t.updates).toHaveLength(1);
    expect(t.updates[0].set.spec.footer).toEqual({ text: 'New footer' });
  });
});

describe('applyComponentsUpdate', () => {
  const base: WhatsAppTemplateComponent[] = [
    { type: 'HEADER', format: 'TEXT', text: 'Old' },
    {
      type: 'BODY',
      text: 'Hi {{1}}',
      example: { body_text: [['Ana']] },
    },
    { type: 'FOOTER', text: 'Bye' },
    {
      type: 'BUTTONS',
      buttons: [
        {
          type: 'URL',
          text: 'Go',
          url: 'https://x.co/{{1}}',
          example: ['https://x.co/a'],
        },
      ],
    },
  ];
  const none: Pick<
    ParsedComponentsEvent,
    'body' | 'header' | 'footer' | 'buttons'
  > = { body: null, header: null, footer: 'Bye', buttons: null };

  it('replaces a text header; a null footer removes it', () => {
    const out = applyComponentsUpdate(base, {
      ...none,
      header: 'New',
      footer: null,
    });
    expect(out.find((c) => c.type === 'HEADER')?.text).toBe('New');
    expect(out.some((c) => c.type === 'FOOTER')).toBe(false);
  });

  it('adds a text header and a footer in Meta order when there were none', () => {
    const out = applyComponentsUpdate([base[1]], {
      ...none,
      header: 'Hello',
      footer: 'Later',
    });
    expect(out.map((c) => c.type)).toEqual(['HEADER', 'BODY', 'FOOTER']);
    expect(out[0]).toEqual({ type: 'HEADER', format: 'TEXT', text: 'Hello' });
  });

  it('never touches a media header', () => {
    const image: WhatsAppTemplateComponent = {
      type: 'HEADER',
      format: 'IMAGE',
      example: { header_handle: ['https://x.co/i.jpg'] },
    };
    const out = applyComponentsUpdate([image, base[1]], {
      ...none,
      header: 'Text',
    });
    expect(out[0]).toEqual(image);
  });

  it('replaces buttons, upper-cases types, copies url and phone, keeps examples', () => {
    const out = applyComponentsUpdate(base, {
      ...none,
      buttons: [
        { type: 'url', text: 'Open', url: 'https://x.co/{{1}}' },
        { type: 'phone_number', text: 'Call', phoneNumber: '+1555' },
      ],
    });
    expect(out.find((c) => c.type === 'BUTTONS')?.buttons).toEqual([
      {
        type: 'URL',
        text: 'Open',
        url: 'https://x.co/{{1}}',
        example: ['https://x.co/a'],
      },
      { type: 'PHONE_NUMBER', text: 'Call', phone_number: '+1555' },
    ]);
    // Never mutates the stored components.
    expect(base[3].buttons?.[0].text).toBe('Go');
  });

  it('null buttons leave them; an empty list removes them', () => {
    expect(applyComponentsUpdate(base, none)).toEqual(base);
    expect(
      applyComponentsUpdate(base, { ...none, buttons: [] }).some(
        (c) => c.type === 'BUTTONS',
      ),
    ).toBe(false);
  });
});

describe('TemplateWebhooksService · network', () => {
  it('never reaches the network', async () => {
    const t = build([[stored()]]);
    await t.service.applyStatus([status()]);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockUndiciCalls.n).toBe(0);
  });
});
