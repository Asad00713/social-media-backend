import { Logger } from '@nestjs/common';
import { getTableName } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { MetaGraphError } from '../channels/services/meta-graph';
import {
  TEMPLATE_LIST_FIELDS,
  TEMPLATE_LIST_FIELDS_PHASE1,
} from '../channels/services/whatsapp.service';
import { GOLDEN_TEMPLATES } from './spec/__fixtures__/golden-templates';
import type { TemplateSpec } from './types/template-spec.types';
import { TEMPLATE_ERRORS } from './whatsapp-template-errors';
import { TemplateSyncService } from './template-sync.service';
import { WabaResolver } from './waba-resolver.service';

// Meta is a mock (WhatsAppService) and so is the db. Both fetches are stubbed
// so a stray call fails loudly instead of reaching Meta; the last case proves
// neither was called.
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

const WS = 'ws-1';
const WABA = 'waba-1';
const STATES = 'whatsapp_waba_states';
const TEMPLATES = 'whatsapp_message_templates';
const MINUTE = 60_000;

const golden = (id: string) => {
  const g = GOLDEN_TEMPLATES.find((x) => x.id === id);
  if (!g) throw new Error(`no golden ${id}`);
  return g;
};
const C1 = golden('C1');
const LTO = golden('LTO');

type Rows = Array<Record<string, unknown>>;

interface Op {
  kind: 'insert' | 'update' | 'delete';
  table: string;
  inTx: boolean;
  values?: any;
  set?: any;
  where?: SQL;
  conflict?: 'nothing' | 'update';
  returning?: boolean;
}

/**
 * A db whose selects answer from per-table queues (in call order) and whose
 * writes are recorded with whether they ran inside the transaction.
 */
function stubDb(selects: Record<string, Rows[]>) {
  const ops: Op[] = [];
  /** What each `.returning()` answers, in call order; default: the row landed. */
  const returning: Rows[] = [];
  const selectWhere: Record<string, SQL[]> = {};
  /** Every `.for(...)` read: its table, lock mode, WHERE, and whether in the tx. */
  const lockedReads: {
    table: string;
    mode: string;
    inTx: boolean;
    where?: SQL;
  }[] = [];
  const timeline: string[] = [];
  let inTx = false;
  let failCommit: Error | null = null;

  const select = jest.fn(() => {
    let table = '';
    let where: SQL | undefined;
    const calledInTx = inTx;
    const chain: Record<string, unknown> = {};
    chain.from = (tbl: unknown) => {
      table = getTableName(tbl as never);
      return chain;
    };
    chain.where = (w: SQL) => {
      where = w;
      (selectWhere[table] ??= []).push(w);
      return chain;
    };
    chain.orderBy = () => chain;
    chain.limit = () => chain;
    chain.for = (mode: string) => {
      lockedReads.push({ table, mode, inTx: calledInTx, where });
      return chain;
    };
    chain.then = (
      resolve: (v: Rows) => unknown,
      reject: (e: unknown) => unknown,
    ) => {
      const next = selects[table]?.shift();
      return next === undefined
        ? reject(new Error(`unexpected select on ${table}`))
        : resolve(next);
    };
    return chain;
  });

  const writer = (kind: Op['kind']) => (tbl: unknown) => {
    const op: Op = { kind, table: getTableName(tbl as never), inTx };
    ops.push(op);
    const chain: Record<string, unknown> = {
      values(v: unknown) {
        op.values = v;
        return chain;
      },
      set(v: unknown) {
        op.set = v;
        return chain;
      },
      where(w: SQL) {
        op.where = w;
        return chain;
      },
      onConflictDoNothing() {
        op.conflict = 'nothing';
        return chain;
      },
      onConflictDoUpdate(c: { set: unknown }) {
        op.conflict = 'update';
        op.set = c.set;
        return chain;
      },
      returning() {
        op.returning = true;
        return chain;
      },
      then(resolve: (v: unknown) => unknown) {
        return resolve(
          op.returning ? (returning.shift() ?? [{ id: 'x' }]) : undefined,
        );
      },
    };
    return chain;
  };

  const tx = {
    select,
    insert: writer('insert'),
    update: writer('update'),
    delete: writer('delete'),
  };
  const transaction = jest.fn(async (fn: (t: typeof tx) => Promise<void>) => {
    inTx = true;
    try {
      await fn(tx);
      if (failCommit) throw failCommit;
      timeline.push('commit');
    } finally {
      inTx = false;
    }
  });

  return {
    db: { transaction, ...tx },
    tx,
    returning,
    ops,
    selectWhere,
    lockedReads,
    timeline,
    failCommitWith: (e: Error) => {
      failCommit = e;
    },
  };
}

function channel(id: number, wabaId = WABA) {
  return {
    id,
    platformAccountId: `pn-${id}`,
    metadata: { wabaId, phoneNumberId: `pn-${id}` },
  };
}

interface BuildOpts {
  state?: Record<string, unknown> | null;
  existing?: Rows;
  submitting?: Rows;
  /** The rows to update or adopt as re-read FOR UPDATE in the transaction
   *  (default: the stored rows, unchanged). */
  locked?: Rows;
  /** Rows re-read after commit for the notifications. */
  notifyRows?: Rows;
  channels?: ReturnType<typeof channel>[];
  /** Replaces the select queues built from the fields above. */
  selects?: Record<string, Rows[]>;
}

function build(o: BuildOpts = {}) {
  const stub = stubDb(
    o.selects ?? {
      [STATES]: [o.state ? [o.state] : []],
      [TEMPLATES]: [
        o.existing ?? [],
        o.submitting ?? [],
        o.locked ?? [...(o.existing ?? []), ...(o.submitting ?? [])],
        o.notifyRows ?? [],
      ],
    },
  );
  const channels = {
    getWorkspaceChannels: jest
      .fn()
      .mockResolvedValue(o.channels ?? [channel(4)]),
    getAccessToken: jest.fn((id: number) => Promise.resolve(`token-${id}`)),
  };
  const resolver = new WabaResolver(channels as never);
  const whatsapp = {
    listMessageTemplates: jest
      .fn()
      .mockResolvedValue({ templates: [], summary: { count: 0, limit: 250 } }),
    getWabaName: jest.fn().mockResolvedValue('Daybreak Coffee'),
  };
  const names = { addLock: jest.fn().mockResolvedValue(undefined) };
  const events = { record: jest.fn().mockResolvedValue(undefined) };
  const notifier = {
    notify: jest.fn(() => {
      stub.timeline.push('notify');
      return Promise.resolve();
    }),
  };
  const service = new TemplateSyncService(
    stub.db as never,
    resolver,
    whatsapp as never,
    names as never,
    events as never,
    notifier as never,
  );
  return { ...stub, service, channels, whatsapp, names, events, notifier };
}

/** A row as Meta's list returns it. */
function metaRow(
  id: string,
  name: string,
  status: string,
  g = C1,
  language = 'en_US',
) {
  return { id, name, language, status, ...g.meta };
}

/** A stored row of the mirror. */
function stored(over: Record<string, unknown> = {}) {
  return {
    id: 'r1',
    workspaceId: WS,
    wabaId: WABA,
    channelId: 4,
    metaTemplateId: '1',
    name: 'weekend_box',
    language: 'en_US',
    category: 'MARKETING',
    requestedCategory: 'MARKETING',
    status: 'PENDING',
    firstApprovedAt: null,
    submittedAt: null,
    spec: null,
    ...over,
  };
}

const sqlOf = (w: SQL | undefined) =>
  w ? new PgDialect().sqlToQuery(w).sql : '';
const statesWrite = (ops: Op[]) => ops.filter((o) => o.table === STATES);
const templateWrites = (ops: Op[]) => ops.filter((o) => o.table === TEMPLATES);
const quiet = () => jest.spyOn(Logger.prototype, 'warn').mockImplementation();

describe('TemplateSyncService', () => {
  it('one Meta list per WABA with two numbers, using the lowest channel', async () => {
    const t = build({ channels: [channel(7), channel(4)] });
    await expect(t.service.syncWorkspace(WS)).resolves.toEqual({ synced: 0 });
    expect(t.whatsapp.listMessageTemplates).toHaveBeenCalledTimes(1);
    expect(t.whatsapp.listMessageTemplates).toHaveBeenCalledWith(
      'token-4',
      WABA,
      { fields: TEMPLATE_LIST_FIELDS, withSummary: true },
    );
  });

  it('syncWorkspace syncs every WABA in turn and sums them', async () => {
    const t = build({
      channels: [channel(4), channel(9, 'waba-2')],
      // Per WABA: its state, then its existing and submitting rows.
      selects: { [STATES]: [[], []], [TEMPLATES]: [[], [], [], []] },
    });
    t.whatsapp.listMessageTemplates
      .mockResolvedValueOnce({
        templates: [metaRow('1', 'a_box', 'PENDING')],
        summary: { count: 1, limit: 250 },
      })
      .mockResolvedValueOnce({
        templates: [
          metaRow('2', 'b_box', 'PENDING'),
          metaRow('3', 'c_box', 'PENDING'),
        ],
        summary: { count: 2, limit: 250 },
      });
    await expect(t.service.syncWorkspace(WS)).resolves.toEqual({ synced: 3 });
    expect(t.whatsapp.listMessageTemplates.mock.calls.map((c) => c[1])).toEqual(
      [WABA, 'waba-2'],
    );
  });

  it('throttled for 5 minutes per WABA; force bypasses; a recent failure also throttles', async () => {
    const fresh = {
      name: 'x',
      lastSyncedAt: new Date(Date.now() - MINUTE),
      lastSyncError: null,
    };
    const throttled = build({ state: fresh });
    await expect(throttled.service.syncWaba(WS, WABA)).resolves.toEqual({
      synced: 0,
      skipped: true,
    });
    expect(throttled.whatsapp.listMessageTemplates).not.toHaveBeenCalled();

    const forced = build({ state: fresh });
    await expect(
      forced.service.syncWaba(WS, WABA, { force: true }),
    ).resolves.toEqual({ synced: 0, skipped: false });
    expect(forced.whatsapp.listMessageTemplates).toHaveBeenCalledTimes(1);

    const failedRecently = build({
      state: {
        name: 'x',
        lastSyncedAt: new Date(Date.now() - 60 * MINUTE),
        lastSyncError: {
          message: 'x',
          at: new Date(Date.now() - MINUTE).toISOString(),
        },
      },
    });
    await expect(
      failedRecently.service.syncWaba(WS, WABA),
    ).resolves.toMatchObject({ skipped: true });
    expect(failedRecently.whatsapp.listMessageTemplates).not.toHaveBeenCalled();

    const stale = build({
      state: {
        name: 'x',
        lastSyncedAt: new Date(Date.now() - 6 * MINUTE),
        lastSyncError: null,
      },
    });
    await stale.service.syncWaba(WS, WABA);
    expect(stale.whatsapp.listMessageTemplates).toHaveBeenCalledTimes(1);
  });

  it('retries once with the Phase 1 fields on "nonexisting field"', async () => {
    quiet();
    const t = build();
    t.whatsapp.listMessageTemplates.mockRejectedValueOnce(
      new MetaGraphError({
        httpStatus: 400,
        code: 100,
        subcode: null,
        type: 'OAuthException',
        message:
          '(#100) Tried accessing nonexisting field (previous_category) on node type (WhatsAppMessageTemplate)',
        userTitle: null,
        userMessage: null,
        fbtraceId: null,
      }),
    );
    await expect(t.service.syncWaba(WS, WABA)).resolves.toEqual({
      synced: 0,
      skipped: false,
    });
    expect(t.whatsapp.listMessageTemplates).toHaveBeenCalledTimes(2);
    expect(t.whatsapp.listMessageTemplates.mock.calls[1][2]).toEqual({
      fields: TEMPLATE_LIST_FIELDS_PHASE1,
      withSummary: false,
    });
    // Phase 1 has no summary: the counts are not written as nulls.
    const [state] = statesWrite(t.ops);
    expect(state.set).not.toHaveProperty('templateCount');
    expect(state.set).not.toHaveProperty('templateLimit');
    expect(state.set.lastSyncError).toBeNull();
  });

  it('does not retry any other Graph error', async () => {
    quiet();
    const t = build();
    t.whatsapp.listMessageTemplates.mockRejectedValueOnce(
      new MetaGraphError({
        httpStatus: 400,
        code: 100,
        subcode: 33,
        type: 'GraphMethodException',
        message: 'Unsupported get request.',
        userTitle: null,
        userMessage: null,
        fbtraceId: null,
      }),
    );
    await t.service.syncWaba(WS, WABA);
    expect(t.whatsapp.listMessageTemplates).toHaveBeenCalledTimes(1);
  });

  it('a Meta failure writes last_sync_error and touches no row', async () => {
    const warn = quiet();
    const t = build({ existing: [stored()] });
    t.whatsapp.listMessageTemplates.mockRejectedValueOnce(
      new MetaGraphError({
        httpStatus: 401,
        code: 190,
        subcode: 463,
        type: 'OAuthException',
        message: 'Error validating access token',
        userTitle: null,
        userMessage: 'Your session has expired.',
        fbtraceId: null,
      }),
    );
    await expect(t.service.syncWaba(WS, WABA)).resolves.toEqual({
      synced: 0,
      skipped: false,
    });
    expect(t.db.transaction).not.toHaveBeenCalled();
    expect(templateWrites(t.ops)).toEqual([]);
    const [state] = statesWrite(t.ops);
    expect(state).toMatchObject({ kind: 'insert', inTx: false });
    expect(state.set.lastSyncError).toEqual({
      message: 'Your session has expired.',
      at: expect.any(String),
    });
    // The success clock is not moved by a failure.
    expect(state.set).not.toHaveProperty('lastSyncedAt');
    expect(warn).toHaveBeenCalled();
    // The log line names the error and its codes, never its message.
    const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('MetaGraphError');
    expect(logged).toContain('code 190');
    expect(logged).toContain('subcode 463');
    expect(logged).not.toContain('Error validating access token');
  });

  it('a failed transaction records a plain message, never the raw database text', async () => {
    const warn = quiet();
    const t = build();
    t.whatsapp.listMessageTemplates.mockResolvedValueOnce({
      templates: [metaRow('1', 'weekend_box', 'APPROVED')],
      summary: { count: 1, limit: 250 },
    });
    t.failCommitWith(
      Object.assign(
        new Error('Failed query: insert ... params: weekend_box,en_US'),
        { name: 'DrizzleQueryError' },
      ),
    );
    await expect(t.service.syncWaba(WS, WABA)).resolves.toEqual({
      synced: 0,
      skipped: false,
    });
    const failure = statesWrite(t.ops).find((o) => !o.inTx);
    expect(failure?.set.lastSyncError.message).toBe(
      TEMPLATE_ERRORS.META_UNAVAILABLE.message,
    );
    const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('DrizzleQueryError');
    expect(logged).not.toContain('weekend_box');
    expect(t.notifier.notify).not.toHaveBeenCalled();
  });

  it('a WABA this workspace lost records our own copy', async () => {
    quiet();
    const t = build({ channels: [] });
    t.channels.getWorkspaceChannels.mockResolvedValue([]);
    await expect(t.service.syncWaba(WS, WABA)).resolves.toEqual({
      synced: 0,
      skipped: false,
    });
    const [state] = statesWrite(t.ops);
    expect(state.set.lastSyncError.message).toBe(
      TEMPLATE_ERRORS.WABA_NOT_FOUND.message,
    );
  });

  it('an unparseable template is stored as OTHER with spec null and does not abort the sync', async () => {
    const t = build();
    t.whatsapp.listMessageTemplates.mockResolvedValueOnce({
      templates: [
        metaRow('1', 'weekend_box', 'APPROVED', C1),
        metaRow('2', 'weekend_offer', 'APPROVED', LTO),
      ],
      summary: { count: 2, limit: 250 },
    });
    await expect(t.service.syncWaba(WS, WABA)).resolves.toEqual({
      synced: 2,
      skipped: false,
    });
    const insert = templateWrites(t.ops).find((o) => o.kind === 'insert');
    expect(insert?.conflict).toBe('nothing');
    const byId = new Map(
      (insert?.values as any[]).map((v) => [v.metaTemplateId, v]),
    );
    expect(byId.get('1')).toMatchObject({
      templateType: 'DEFAULT',
      spec: C1.spec,
      workspaceId: WS,
      wabaId: WABA,
      channelId: 4,
      status: 'APPROVED',
      firstApprovedAt: expect.any(Date),
    });
    expect(byId.get('2')).toMatchObject({ templateType: 'OTHER', spec: null });
    // Inserts carry no History event.
    expect(t.events.record).not.toHaveBeenCalled();
  });

  it('keeps fill-from of an existing row when re-deriving its spec', async () => {
    const before = C1.spec as TemplateSpec;
    const local: TemplateSpec = {
      ...before,
      variables: before.variables.map((v, i) =>
        i === 0 ? { ...v, fillFrom: { kind: 'contact.first_name' } } : v,
      ),
    };
    const t = build({ existing: [stored({ spec: local })] });
    t.whatsapp.listMessageTemplates.mockResolvedValueOnce({
      templates: [metaRow('1', 'weekend_box', 'PENDING')],
      summary: { count: 1, limit: 250 },
    });
    await t.service.syncWaba(WS, WABA);
    const update = templateWrites(t.ops).find((o) => o.kind === 'update');
    expect(update?.set.spec.variables[0].fillFrom).toEqual({
      kind: 'contact.first_name',
    });
    expect(update?.set.spec.variables[1].fillFrom).toEqual({ kind: 'ask' });
    expect(update?.set.templateType).toBe('DEFAULT');
  });

  it('one stored row with an unreadable spec never fails the WABA sync', async () => {
    const warn = quiet();
    const before = C1.spec as TemplateSpec;
    const good: TemplateSpec = {
      ...before,
      variables: before.variables.map((v) => ({
        ...v,
        fillFrom: { kind: 'contact.first_name' },
      })),
    };
    const t = build({
      existing: [
        stored({ id: 'bad', metaTemplateId: '1', spec: { version: 7 } }),
        stored({
          id: 'good',
          metaTemplateId: '2',
          name: 'other_box',
          spec: good,
        }),
      ],
    });
    t.whatsapp.listMessageTemplates.mockResolvedValueOnce({
      templates: [
        metaRow('1', 'weekend_box', 'PENDING'),
        metaRow('2', 'other_box', 'PENDING'),
      ],
      summary: { count: 2, limit: 250 },
    });
    await expect(t.service.syncWaba(WS, WABA)).resolves.toEqual({
      synced: 2,
      skipped: false,
    });
    const updates = templateWrites(t.ops).filter((o) => o.kind === 'update');
    const bad = updates.find((o) => o.set.name === 'weekend_box');
    const ok = updates.find((o) => o.set.name === 'other_box');
    // The bad row falls back to the fresh parse: every fill-from is `ask`.
    expect(bad?.set.spec).toEqual(C1.spec);
    expect(ok?.set.spec.variables[0].fillFrom).toEqual({
      kind: 'contact.first_name',
    });
    const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('bad');
    expect(statesWrite(t.ops)[0].set.lastSyncError).toBeNull();
  });

  it('writes in one transaction: delete (+lock), revert, update, adopt, insert, state', async () => {
    const now = Date.now();
    const t = build({
      state: { name: null, lastSyncedAt: null, lastSyncError: null },
      existing: [
        stored({ id: 'keep', metaTemplateId: '1', status: 'PENDING' }),
        stored({
          id: 'gone',
          metaTemplateId: '99',
          name: 'old_box',
          status: 'APPROVED',
          firstApprovedAt: new Date(now - 60 * MINUTE),
        }),
      ],
      submitting: [
        stored({
          id: 'adopt',
          metaTemplateId: null,
          name: 'new_box',
          status: 'SUBMITTING',
          submittedAt: new Date(now - MINUTE),
        }),
        stored({
          id: 'stale',
          metaTemplateId: null,
          name: 'stale_box',
          status: 'SUBMITTING',
          submittedAt: new Date(now - 11 * MINUTE),
        }),
      ],
    });
    t.whatsapp.listMessageTemplates.mockResolvedValueOnce({
      templates: [
        metaRow('1', 'weekend_box', 'APPROVED'),
        metaRow('5', 'new_box', 'PENDING'),
        metaRow('6', 'brand_new', 'PENDING'),
      ],
      summary: { count: 3, limit: 250 },
    });

    await expect(t.service.syncWaba(WS, WABA)).resolves.toEqual({
      synced: 3,
      skipped: false,
    });

    expect(t.db.transaction).toHaveBeenCalledTimes(1);
    const inTx = t.ops.filter((o) => o.inTx);
    expect(inTx).toHaveLength(t.ops.length);
    expect(inTx.map((o) => `${o.kind}:${o.table}`)).toEqual([
      `delete:${TEMPLATES}`,
      `update:${TEMPLATES}`, // revert
      `update:${TEMPLATES}`, // update `keep`
      `update:${TEMPLATES}`, // adopt
      `insert:${TEMPLATES}`,
      `insert:${STATES}`,
    ]);

    // Delete: the ever-approved name is locked for 30 days first.
    expect(t.names.addLock).toHaveBeenCalledTimes(1);
    const [exec, lock] = t.names.addLock.mock.calls[0];
    expect(exec).toBeDefined();
    expect(exec).not.toBe(t.db);
    expect(lock).toMatchObject({
      wabaId: WABA,
      name: 'old_box',
      language: 'en_US',
      source: 'deleted_elsewhere',
    });
    const days =
      ((lock as { lockedUntil: Date }).lockedUntil.getTime() - now) /
      (24 * 60 * MINUTE);
    expect(Math.round(days)).toBe(30);

    // Revert: back to DRAFT with META_UNAVAILABLE, only if still SUBMITTING.
    const revert = inTx[1];
    expect(revert.set).toMatchObject({
      status: 'DRAFT',
      lastSubmitError: {
        code: 'META_UNAVAILABLE',
        message: TEMPLATE_ERRORS.META_UNAVAILABLE.message,
        metaCode: null,
        metaSubcode: null,
      },
    });
    expect(sqlOf(revert.where)).toMatch(/"status" = \$\d+/);
    expect(sqlOf(revert.where)).toMatch(/"meta_template_id" is null/);

    // Update + adopt write Meta's columns and the status plan.
    expect(inTx[2].set).toMatchObject({
      metaTemplateId: '1',
      status: 'APPROVED',
      firstApprovedAt: expect.any(Date),
      lastSyncedAt: expect.any(Date),
    });
    expect(inTx[3].set).toMatchObject({
      metaTemplateId: '5',
      name: 'new_box',
      status: 'PENDING',
    });
    // Both changed status: two History events, inside the transaction.
    expect(t.events.record).toHaveBeenCalledTimes(2);
    expect(t.events.record.mock.calls.map((c) => c[1])).toEqual([
      expect.objectContaining({
        templateId: 'keep',
        workspaceId: WS,
        type: 'status_changed',
        fromStatus: 'PENDING',
        toStatus: 'APPROVED',
      }),
      expect.objectContaining({
        templateId: 'adopt',
        fromStatus: 'SUBMITTING',
        toStatus: 'PENDING',
      }),
    ]);

    // Insert: only the brand-new template.
    expect((inTx[4].values as any[]).map((v) => v.metaTemplateId)).toEqual([
      '6',
    ]);

    // State: counts, clock, error cleared, name fetched on the first sync.
    expect(inTx[5].set).toMatchObject({
      templateCount: 3,
      templateLimit: 250,
      lastSyncedAt: expect.any(Date),
      lastSyncError: null,
      name: 'Daybreak Coffee',
    });
  });

  describe('unanswered SUBMITTING rows past 10 minutes', () => {
    const LOCKS = 'whatsapp_template_name_locks';
    const queryOf = (w: SQL | undefined) =>
      w ? new PgDialect().sqlToQuery(w) : { sql: '', params: [] };
    const old = () => new Date(Date.now() - 11 * MINUTE);

    it('a library claim is deleted and every name lock is left alone, not reverted to a spec-less DRAFT', async () => {
      const t = build({
        submitting: [
          stored({
            id: 'claim',
            metaTemplateId: null,
            name: 'order_update',
            language: 'en_US',
            status: 'SUBMITTING',
            spec: null,
            libraryTemplateName: 'lib_order_update',
            submittedAt: old(),
          }),
        ],
      });
      await t.service.syncWaba(WS, WABA);

      const writes = t.ops.filter((o) => o.inTx);
      // The claim goes: no row of it is ever written back as a DRAFT.
      expect(
        templateWrites(t.ops).filter(
          (o) => o.kind === 'update' && o.set?.status === 'DRAFT',
        ),
      ).toEqual([]);
      const [dropClaim] = templateWrites(writes).filter(
        (o) => o.kind === 'delete',
      );
      expect(dropClaim).toBeDefined();
      const claimSql = queryOf(dropClaim.where);
      expect(claimSql.params).toEqual(
        expect.arrayContaining(['claim', WS, WABA, 'SUBMITTING']),
      );
      expect(claimSql.sql).toMatch(/"meta_template_id" is null/);
      expect(claimSql.sql).toMatch(/"spec" is null/);
      expect(claimSql.sql).toMatch(/"library_template_name" is not null/);

      // A lock on that name (Meta's, or another workspace's on the WABA)
      // survives: nothing writes the locks table, and no lock helper runs.
      expect(t.ops.filter((o) => o.table === LOCKS)).toEqual([]);
      expect(t.names.addLock).not.toHaveBeenCalled();
      expect(t.db.transaction).toHaveBeenCalledTimes(1);
    });

    it('an ordinary SUBMITTING draft is still reverted to a DRAFT, nothing deleted', async () => {
      const t = build({
        submitting: [
          stored({
            id: 'plain',
            metaTemplateId: null,
            status: 'SUBMITTING',
            spec: C1.spec,
            libraryTemplateName: null,
            submittedAt: old(),
          }),
        ],
      });
      await t.service.syncWaba(WS, WABA);

      expect(t.ops.filter((o) => o.kind === 'delete')).toEqual([]);
      const reverts = templateWrites(t.ops).filter((o) => o.kind === 'update');
      expect(reverts).toHaveLength(1);
      expect(reverts[0].set).toMatchObject({
        status: 'DRAFT',
        lastSubmitError: { code: 'META_UNAVAILABLE' },
      });
      const q = queryOf(reverts[0].where);
      expect(q.params).toEqual(expect.arrayContaining(['plain', WS]));
      expect(q.sql).toMatch(/"meta_template_id" is null/);
    });

    it('both writes re-check the 10-minute age, so a row submitted again since the read (fresh submitted_at) is left alone', async () => {
      const before = Date.now();
      const t = build({
        submitting: [
          stored({
            id: 'claim',
            metaTemplateId: null,
            name: 'lib_one',
            status: 'SUBMITTING',
            spec: null,
            libraryTemplateName: 'lib_one',
            submittedAt: old(),
          }),
          stored({
            id: 'plain',
            metaTemplateId: null,
            name: 'plain_one',
            status: 'SUBMITTING',
            spec: C1.spec,
            libraryTemplateName: null,
            submittedAt: old(),
          }),
        ],
      });
      await t.service.syncWaba(WS, WABA);

      const [drop] = templateWrites(t.ops).filter((o) => o.kind === 'delete');
      const [revert] = templateWrites(t.ops).filter((o) => o.kind === 'update');
      for (const w of [drop, revert]) {
        const q = queryOf(w.where);
        expect(q.sql).toMatch(
          /"submitted_at" is null or "[a-z_]+"\."submitted_at" <= \$\d+\)/,
        );
        // The driver form of a timestamp is an ISO string.
        const stamp = q.params.find(
          (p) =>
            p instanceof Date ||
            (typeof p === 'string' && /^\d{4}-\d\d-\d\dT/.test(p)),
        ) as Date | string;
        const cutoff = new Date(stamp);
        // The cutoff is the sync's clock minus the 10 minutes.
        expect(cutoff.getTime()).toBeGreaterThanOrEqual(before - 10 * MINUTE);
        expect(cutoff.getTime()).toBeLessThanOrEqual(Date.now() - 10 * MINUTE);
      }
    });

    it('a claim and an ordinary draft in one sync: the claim goes, only the draft is reverted', async () => {
      const t = build({
        submitting: [
          stored({
            id: 'claim',
            metaTemplateId: null,
            name: 'lib_one',
            status: 'SUBMITTING',
            spec: null,
            libraryTemplateName: 'lib_one',
            submittedAt: old(),
          }),
          stored({
            id: 'plain',
            metaTemplateId: null,
            name: 'plain_one',
            status: 'SUBMITTING',
            spec: C1.spec,
            libraryTemplateName: null,
            submittedAt: old(),
          }),
        ],
      });
      await t.service.syncWaba(WS, WABA);

      const revert = templateWrites(t.ops).filter((o) => o.kind === 'update');
      expect(revert).toHaveLength(1);
      expect(queryOf(revert[0].where).params).toContain('plain');
      expect(queryOf(revert[0].where).params).not.toContain('claim');
      const dropClaim = templateWrites(t.ops).filter(
        (o) => o.kind === 'delete',
      );
      expect(dropClaim).toHaveLength(1);
      expect(queryOf(dropClaim[0].where).params).toContain('claim');
      expect(t.ops.filter((o) => o.table === LOCKS)).toEqual([]);
    });
  });

  it('an empty Meta list deletes every Meta row and never a local one', async () => {
    const t = build({
      existing: [
        stored({ id: 'r1', metaTemplateId: '1' }),
        stored({ id: 'r2', metaTemplateId: '2', name: 'b' }),
      ],
      submitting: [
        stored({
          id: 's1',
          metaTemplateId: null,
          status: 'SUBMITTING',
          submittedAt: new Date(),
        }),
      ],
    });
    await t.service.syncWaba(WS, WABA);

    // The existing-rows query only ever sees Meta rows.
    const existingWhere = sqlOf(t.selectWhere[TEMPLATES][0]);
    expect(existingWhere).toMatch(/"meta_template_id" is not null/);
    expect(existingWhere).toMatch(/"status" not in/);
    expect(existingWhere).toMatch(/"workspace_id" = \$\d+/);
    expect(existingWhere).toMatch(/"waba_id" = \$\d+/);

    const deletes = templateWrites(t.ops).filter((o) => o.kind === 'delete');
    expect(deletes).toHaveLength(2);
    // The young SUBMITTING row is neither deleted nor reverted.
    expect(templateWrites(t.ops).filter((o) => o.kind === 'update')).toEqual(
      [],
    );
  });

  it('fetches the WABA name only when unknown or forced, and survives its failure', async () => {
    quiet();
    const known = build({
      state: {
        name: 'Daybreak Coffee',
        lastSyncedAt: null,
        lastSyncError: null,
      },
    });
    await known.service.syncWaba(WS, WABA);
    expect(known.whatsapp.getWabaName).not.toHaveBeenCalled();

    const failing = build();
    failing.whatsapp.getWabaName.mockRejectedValueOnce(new Error('down'));
    await expect(failing.service.syncWaba(WS, WABA)).resolves.toEqual({
      synced: 0,
      skipped: false,
    });
    const [state] = statesWrite(failing.ops);
    expect(state.set.lastSyncError).toBeNull();
    expect(state.set).not.toHaveProperty('name');
  });

  it('plans an update from the row re-read FOR UPDATE inside the transaction', async () => {
    // The unlocked read saw PENDING; a webhook committed APPROVED before the
    // lock. Planning from the locked row records nothing a second time.
    const t = build({
      existing: [stored({ status: 'PENDING' })],
      locked: [stored({ status: 'APPROVED', firstApprovedAt: new Date() })],
    });
    t.whatsapp.listMessageTemplates.mockResolvedValueOnce({
      templates: [metaRow('1', 'weekend_box', 'APPROVED')],
      summary: { count: 1, limit: 250 },
    });
    await t.service.syncWaba(WS, WABA);

    expect(t.lockedReads).toHaveLength(1);
    const [read] = t.lockedReads;
    expect(read).toMatchObject({
      table: TEMPLATES,
      mode: 'update',
      inTx: true,
    });
    const where = sqlOf(read.where);
    expect(where).toMatch(/"workspace_id" = \$\d+/);
    expect(where).toMatch(/"id" in/);

    expect(t.events.record).not.toHaveBeenCalled();
    expect(t.notifier.notify).not.toHaveBeenCalled();
    // The newer-webhook guard is still on the UPDATE itself.
    const [update] = templateWrites(t.ops).filter((o) => o.kind === 'update');
    expect(update.inTx).toBe(true);
    expect(sqlOf(update.where)).toMatch(/"meta_updated_at"/);
  });

  it('a row deleted before the lock is not written', async () => {
    const t = build({
      existing: [stored({ status: 'PENDING' })],
      locked: [],
    });
    t.whatsapp.listMessageTemplates.mockResolvedValueOnce({
      templates: [metaRow('1', 'weekend_box', 'APPROVED')],
      summary: { count: 1, limit: 250 },
    });
    await t.service.syncWaba(WS, WABA);
    expect(templateWrites(t.ops).filter((o) => o.kind === 'update')).toEqual(
      [],
    );
    expect(t.events.record).not.toHaveBeenCalled();
  });

  it('notifies after commit, not inside the transaction', async () => {
    const committed = stored({ status: 'APPROVED', submittedByUserId: 'u1' });
    const t = build({
      existing: [stored({ status: 'PENDING' })],
      notifyRows: [committed],
    });
    t.whatsapp.listMessageTemplates.mockResolvedValueOnce({
      templates: [metaRow('1', 'weekend_box', 'APPROVED')],
      summary: { count: 1, limit: 250 },
    });
    await t.service.syncWaba(WS, WABA);
    expect(t.timeline).toEqual(['commit', 'notify']);
    // From the committed row, re-read after the transaction.
    expect(t.notifier.notify).toHaveBeenCalledWith(committed, 'APPROVED');
  });

  it('a notification that throws does not affect the sync', async () => {
    quiet();
    const t = build({
      existing: [stored({ status: 'PENDING' })],
      notifyRows: [stored({ status: 'REJECTED' })],
    });
    t.notifier.notify.mockImplementationOnce(() =>
      Promise.reject(new Error('bell down')),
    );
    t.whatsapp.listMessageTemplates.mockResolvedValueOnce({
      templates: [metaRow('1', 'weekend_box', 'REJECTED')],
      summary: { count: 1, limit: 250 },
    });
    await expect(t.service.syncWaba(WS, WABA)).resolves.toEqual({
      synced: 1,
      skipped: false,
    });
    expect(statesWrite(t.ops).filter((o) => !o.inTx)).toEqual([]);
  });

  it('a concurrent second call for the same WABA is skipped', async () => {
    const t = build();
    let release: (v: unknown) => void = () => undefined;
    t.whatsapp.listMessageTemplates.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const first = t.service.syncWaba(WS, WABA);
    expect(t.service.isSyncing(WS, WABA)).toBe(true);
    await expect(
      t.service.syncWaba(WS, WABA, { force: true }),
    ).resolves.toEqual({ synced: 0, skipped: true });
    release({ templates: [], summary: { count: 0, limit: 250 } });
    await expect(first).resolves.toEqual({ synced: 0, skipped: false });
    expect(t.service.isSyncing(WS, WABA)).toBe(false);
    expect(t.whatsapp.listMessageTemplates).toHaveBeenCalledTimes(1);
  });

  it('an update into DELETED locks the name once, in the transaction; a repeat does not', async () => {
    const approvedAt = new Date(Date.now() - 60 * MINUTE);
    const t = build({
      existing: [stored({ status: 'APPROVED', firstApprovedAt: approvedAt })],
    });
    t.whatsapp.listMessageTemplates.mockResolvedValueOnce({
      templates: [metaRow('1', 'weekend_box', 'DELETED')],
      summary: { count: 1, limit: 250 },
    });
    await t.service.syncWaba(WS, WABA);
    expect(t.names.addLock).toHaveBeenCalledTimes(1);
    const [exec, lock] = t.names.addLock.mock.calls[0];
    expect(exec).toBe(t.tx);
    expect(lock).toMatchObject({
      wabaId: WABA,
      name: 'weekend_box',
      language: 'en_US',
      source: 'deleted_elsewhere',
    });

    // Every later sync still lists it DELETED: the lock must not slide.
    const again = build({
      existing: [stored({ status: 'DELETED', firstApprovedAt: approvedAt })],
    });
    again.whatsapp.listMessageTemplates.mockResolvedValueOnce({
      templates: [metaRow('1', 'weekend_box', 'DELETED')],
      summary: { count: 1, limit: 250 },
    });
    await again.service.syncWaba(WS, WABA);
    expect(again.names.addLock).not.toHaveBeenCalled();
  });

  it('a vanished row that was already DELETED adds no lock', async () => {
    const t = build({
      existing: [
        stored({ status: 'DELETED', firstApprovedAt: new Date(0) }),
        stored({
          id: 'r2',
          metaTemplateId: '2',
          name: 'other_box',
          status: 'PENDING_DELETION',
          firstApprovedAt: new Date(0),
        }),
      ],
    });
    await t.service.syncWaba(WS, WABA);
    expect(
      templateWrites(t.ops).filter((o) => o.kind === 'delete'),
    ).toHaveLength(2);
    expect(t.names.addLock).not.toHaveBeenCalled();
  });

  it('never overwrites a row a webhook wrote after the list was fetched', async () => {
    let listedBy = 0;
    const before = Date.now();
    const t = build({ existing: [stored({ status: 'PENDING' })] });
    t.whatsapp.listMessageTemplates.mockImplementationOnce(() => {
      listedBy = Date.now();
      return Promise.resolve({
        templates: [metaRow('1', 'weekend_box', 'APPROVED')],
        summary: { count: 1, limit: 250 },
      });
    });
    // The guarded UPDATE matched nothing: a webhook got there first.
    t.returning.push([]);
    await expect(t.service.syncWaba(WS, WABA)).resolves.toMatchObject({
      skipped: false,
    });

    const update = templateWrites(t.ops).find((o) => o.kind === 'update');
    const q = new PgDialect().sqlToQuery(update?.where as SQL);
    expect(q.sql).toMatch(
      /"meta_updated_at" is null or "whatsapp_message_templates"\."meta_updated_at" <= \$\d+/,
    );
    // The bound is taken just before the list call.
    const bound = q.params
      .map((p) =>
        p instanceof Date
          ? p.getTime()
          : typeof p === 'string'
            ? Date.parse(p)
            : Number.NaN,
      )
      .find((ms) => !Number.isNaN(ms));
    expect(bound).toBeGreaterThanOrEqual(before);
    expect(bound).toBeLessThanOrEqual(listedBy);

    // Skipped: no History event, no bell (and no re-read for one).
    expect(t.events.record).not.toHaveBeenCalled();
    expect(t.notifier.notify).not.toHaveBeenCalled();
  });

  it('Phase 1 keeps the newer columns and the stored TTL in the spec', async () => {
    quiet();
    const C6 = golden('C6');
    const t = build({
      existing: [
        stored({
          status: 'APPROVED',
          category: 'UTILITY',
          requestedCategory: 'UTILITY',
          firstApprovedAt: new Date(0),
          spec: C6.spec,
          ttlSeconds: 3600,
          parameterFormat: 'POSITIONAL',
          subCategory: 'ORDER_DETAILS',
          qualityScore: 'GREEN',
        }),
      ],
    });
    t.whatsapp.listMessageTemplates
      .mockRejectedValueOnce(
        new MetaGraphError({
          httpStatus: 400,
          code: 100,
          subcode: null,
          type: 'OAuthException',
          message:
            '(#100) Tried accessing nonexisting field (previous_category) on node type (WhatsAppMessageTemplate)',
          userTitle: null,
          userMessage: null,
          fbtraceId: null,
        }),
      )
      .mockResolvedValueOnce({
        // The Phase 1 fields: no format, no TTL.
        templates: [
          {
            ...metaRow('1', 'weekend_box', 'APPROVED', C6),
            parameter_format: undefined,
            message_send_ttl_seconds: undefined,
          },
        ],
        summary: { count: 1, limit: 250 },
      });
    await t.service.syncWaba(WS, WABA);

    const update = templateWrites(t.ops).find((o) => o.kind === 'update');
    for (const column of [
      'subCategory',
      'parameterFormat',
      'ttlSeconds',
      'qualityScore',
      'previousCategory',
    ]) {
      expect(update?.set).not.toHaveProperty(column);
    }
    expect(update?.set.spec.ttlSeconds).toBe(3600);
    expect(update?.set.spec.parameterFormat).toBe('POSITIONAL');
  });

  it('a template first seen after approval gets firstApprovedAt; first seen deleted, its lock', async () => {
    const t = build();
    t.whatsapp.listMessageTemplates.mockResolvedValueOnce({
      templates: [
        metaRow('7', 'paused_box', 'PAUSED'),
        metaRow('8', 'gone_box', 'DELETED'),
        metaRow('9', 'new_box', 'PENDING'),
        metaRow('10', 'back_box', 'REINSTATED'),
      ],
      summary: { count: 4, limit: 250 },
    });
    await t.service.syncWaba(WS, WABA);

    const insert = templateWrites(t.ops).find((o) => o.kind === 'insert');
    const firstApproved = Object.fromEntries(
      (insert?.values as any[]).map((v) => [v.name, v.firstApprovedAt]),
    );
    expect(firstApproved.paused_box).toBeInstanceOf(Date);
    expect(firstApproved.gone_box).toBeInstanceOf(Date);
    expect(firstApproved.back_box).toBeInstanceOf(Date);
    expect(firstApproved.new_box).toBeNull();

    expect(t.names.addLock).toHaveBeenCalledTimes(1);
    expect(t.names.addLock).toHaveBeenCalledWith(
      t.tx,
      expect.objectContaining({
        name: 'gone_box',
        source: 'deleted_elsewhere',
      }),
    );
  });

  it('never reaches the network', async () => {
    const t = build();
    await t.service.syncWorkspace(WS, { force: true });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockUndiciCalls.n).toBe(0);
  });
});
