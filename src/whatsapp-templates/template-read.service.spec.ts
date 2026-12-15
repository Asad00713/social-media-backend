import { HttpException, Logger } from '@nestjs/common';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { WhatsAppMessageTemplate } from '../drizzle/schema/whatsapp-templates.schema';
import { TemplateReadService } from './template-read.service';
import type { TemplateSyncService } from './template-sync.service';
import type { WabaResolver } from './waba-resolver.service';
import type { ListTemplatesQuery } from './dto/list-templates.query';

// No HTTP here: the db, the resolver and the sync are stubs. Both fetches are
// stubbed anyway so a stray Graph client import fails loudly; the last case
// proves neither was called.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));
const mockFetchCalls = { n: 0 };
const originalFetch = global.fetch;
beforeAll(() => {
  global.fetch = (() => {
    mockFetchCalls.n++;
    return Promise.reject(new Error('fetch is stubbed in this spec'));
  }) as never;
});
afterAll(() => {
  global.fetch = originalFetch;
});
afterEach(() => jest.restoreAllMocks());

const WS = '11111111-1111-4111-8111-111111111111';
const OTHER_WS = '99999999-9999-4999-8999-999999999999';
const WABA = 'waba-1';
const WABA_2 = 'waba-2';
const NOW = new Date('2026-12-15T20:00:00Z');
const SARA = '33333333-3333-4333-8333-333333333333';
const OMAR = '44444444-4444-4444-8444-444444444444';
const MANAGER = { canManage: true };
const GUEST = { canManage: false };

let seq = 0;
/** A uuid-shaped id, unique per call. */
function uid(): string {
  seq += 1;
  return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
}

type Row = Record<string, any>;

/** A full row of the mirror: an APPROVED Meta template by default. */
function tpl(
  over: Partial<WhatsAppMessageTemplate> = {},
): WhatsAppMessageTemplate {
  return {
    id: uid(),
    workspaceId: WS,
    channelId: 4,
    wabaId: WABA,
    metaTemplateId: `meta-${seq}`,
    name: 'weekend_box',
    language: 'en_US',
    category: 'MARKETING',
    status: 'APPROVED',
    rejectionReason: null,
    components: [{ type: 'BODY', text: 'Your box is ready.' }],
    lastSyncedAt: null,
    title: null,
    templateType: 'DEFAULT',
    subCategory: null,
    parameterFormat: 'POSITIONAL',
    spec: null,
    requestedCategory: null,
    previousCategory: null,
    categoryChangedAt: null,
    pendingCategory: null,
    pendingCategoryAt: null,
    qualityScore: 'GREEN',
    qualityUpdatedAt: null,
    rejectionInfo: null,
    pausedUntil: null,
    pauseReason: null,
    disabledAt: null,
    ttlSeconds: null,
    libraryTemplateName: null,
    origin: null,
    createdByUserId: null,
    submittedByUserId: null,
    lastEditedByUserId: null,
    lastSentByUserId: null,
    submittedAt: null,
    firstApprovedAt: null,
    lastEditedAt: null,
    lastSentAt: null,
    metaUpdatedAt: null,
    lastSubmitError: null,
    draftVersion: 0,
    createdAt: new Date('2026-12-01T10:00:00Z'),
    updatedAt: new Date('2026-12-01T10:00:00Z'),
    ...over,
  };
}

const draft = (over: Partial<WhatsAppMessageTemplate> = {}) =>
  tpl({ status: 'DRAFT', metaTemplateId: null, qualityScore: null, ...over });

interface World {
  templates?: WhatsAppMessageTemplate[];
  users?: Row[];
  places?: Row[];
  workspaces?: Row[];
  states?: Row[];
  events?: Row[];
}

interface Asked {
  table: string;
  params: unknown[];
}

/**
 * A drizzle select chain that answers from an in-memory world. The WHERE is
 * honoured through its parameters: a templates row is returned only when
 * every parameter is one of its values (workspace, WABA, id, name), so a
 * missing condition shows as a wrong answer. Every query is recorded.
 */
function stubDb(world: World) {
  const asked: Asked[] = [];
  const answer = (table: string, params: unknown[]): Row[] => {
    const has = (v: unknown) => params.includes(v);
    switch (table) {
      case 'whatsapp_message_templates':
        return (world.templates ?? []).filter((r) =>
          params.every((p) => (Object.values(r) as unknown[]).includes(p)),
        );
      case 'users':
        return (world.users ?? []).filter((u) => has(u.id));
      case 'whatsapp_saved_places':
        return (world.places ?? []).filter((p) => has(p.workspaceId));
      case 'workspace':
        return (world.workspaces ?? []).filter((w) => has(w.id));
      case 'whatsapp_waba_states':
        return (world.states ?? []).filter(
          (s) => has(s.workspaceId) && has(s.wabaId),
        );
      case 'whatsapp_template_events':
        return (world.events ?? [])
          .filter((e) => has(e.workspaceId) && has(e.templateId))
          .sort(
            (a, b) =>
              (b.createdAt as Date).getTime() - (a.createdAt as Date).getTime(),
          );
      default:
        throw new Error(`unexpected query on ${table}`);
    }
  };
  const select = jest.fn(() => {
    let table = '';
    let params: unknown[] = [];
    const chain: Record<string, unknown> = {};
    chain.from = (t: unknown) => {
      table = getTableName(t as never);
      return chain;
    };
    chain.where = (w: SQL) => {
      params = new PgDialect().sqlToQuery(w).params;
      return chain;
    };
    chain.limit = () => chain;
    chain.orderBy = () => chain;
    chain.then = (
      resolve: (v: Row[]) => unknown,
      reject: (e: unknown) => unknown,
    ) => {
      asked.push({ table, params });
      try {
        return resolve(answer(table, params));
      } catch (e) {
        return reject(e);
      }
    };
    return chain;
  });
  return { db: { select }, asked };
}

interface Channel {
  id: number;
  nickname: string | null;
  displayName: string;
  metadata: Record<string, unknown>;
}

const channel = (
  id: number,
  wabaId: string,
  over: Partial<Channel> = {},
): Channel => ({
  id,
  nickname: null,
  displayName: `Number ${id}`,
  metadata: { wabaId, displayPhoneNumber: `+1 555 01${id}` },
  ...over,
});

function build(
  world: World,
  wabas: { wabaId: string; channels: Channel[] }[] = [
    { wabaId: WABA, channels: [channel(41, WABA)] },
  ],
) {
  const { db, asked } = stubDb(world);
  const resolver = { listWabas: jest.fn().mockResolvedValue(wabas) };
  const sync = {
    isSyncing: jest.fn().mockReturnValue(false),
    syncWaba: jest.fn().mockResolvedValue({ synced: 0, skipped: true }),
  };
  const service = new TemplateReadService(
    db as never,
    resolver as unknown as WabaResolver,
    sync as unknown as TemplateSyncService,
  );
  return { service, asked, resolver, sync };
}

const list = (
  s: TemplateReadService,
  q: Partial<ListTemplatesQuery> = {},
  viewer = MANAGER,
) => s.listGroups(WS, q as ListTemplatesQuery, viewer, NOW);

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(HttpException);
    return {
      status: (err as HttpException).getStatus(),
      code: ((err as HttpException).getResponse() as { code: string }).code,
    };
  }
  throw new Error('expected a rejection');
};

/** A state fresh enough that the 5-minute throttle is closed. */
const freshState = (over: Row = {}): Row => ({
  workspaceId: WS,
  wabaId: WABA,
  name: 'Daybreak Coffee',
  templateCount: 10,
  templateLimit: 250,
  lastSyncedAt: new Date(NOW.getTime() - 60_000),
  lastSyncError: null,
  ...over,
});

// ===================================================================== list

describe('TemplateReadService.listGroups', () => {
  it('list returns without waiting for the sync', async () => {
    const t = build({ templates: [tpl()] });
    t.sync.syncWaba.mockReturnValue(new Promise(() => undefined));
    const out = await list(t.service);
    expect(out.groups).toHaveLength(1);
    expect(t.sync.syncWaba).toHaveBeenCalledWith(WS, WABA);
  });

  it('a failed sync shows through lastSyncError, never as a rejection', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const error = { message: 'Couldn’t reach Meta.', at: NOW.toISOString() };
    const t = build({
      templates: [tpl()],
      states: [freshState({ lastSyncError: error })],
    });
    t.sync.syncWaba.mockRejectedValue(new Error('boom'));
    const out = await list(t.service);
    expect(out.sync).toEqual({
      lastSyncedAt: new Date(NOW.getTime() - 60_000).toISOString(),
      error,
      stale: false,
    });
    // Let the rejected kick settle: it is caught, not unhandled.
    await new Promise((r) => setImmediate(r));
  });

  it('stale while a sync runs: one already running, or one this read starts', async () => {
    // Already running before the read.
    const running = build({ templates: [], states: [freshState()] });
    running.sync.isSyncing.mockReturnValue(true);
    expect((await list(running.service)).sync.stale).toBe(true);

    // Not running; throttle open (no state yet): the kick starts one.
    const starts = build({ templates: [] });
    starts.sync.isSyncing.mockReturnValueOnce(false).mockReturnValueOnce(true);
    expect((await list(starts.service)).sync.stale).toBe(true);
  });

  it('not stale when the throttle makes the kick a no-op', async () => {
    // The kick claims the WABA for a moment even when it will skip.
    const t = build({ templates: [], states: [freshState()] });
    t.sync.isSyncing.mockReturnValueOnce(false).mockReturnValueOnce(true);
    expect((await list(t.service)).sync.stale).toBe(false);
  });

  it('counts ignore the status filter but honour category', async () => {
    const t = build({
      templates: [
        tpl({ name: 'a_active' }),
        tpl({ name: 'b_paused', status: 'PAUSED' }),
        tpl({ name: 'c_rejected', status: 'REJECTED' }),
        draft({ name: 'd_draft' }),
        tpl({
          name: 'e_submitting',
          status: 'SUBMITTING',
          metaTemplateId: null,
        }),
        tpl({ name: 'f_archived', status: 'ARCHIVED' }),
        tpl({ name: 'g_utility', category: 'UTILITY' }),
      ],
    });
    const out = await list(t.service, {
      status: ['active'],
      category: ['MARKETING'],
    });
    expect(out.groups.map((g) => g.name)).toEqual(['a_active']);
    expect(out.counts).toEqual({
      all: 6,
      active: 1,
      in_review: 0,
      rejected: 1,
      paused: 1,
      draft: 2,
      disabled: 0,
    });
  });

  it('draft matches submitting; the status filter reads the primary language', async () => {
    const first = new Date('2026-12-01T10:00:00Z');
    const later = new Date('2026-12-05T10:00:00Z');
    const t = build({
      templates: [
        draft({ name: 'a' }),
        tpl({ name: 'b', status: 'SUBMITTING', metaTemplateId: null }),
        // Primary (earliest) is REJECTED; the later language is APPROVED.
        tpl({ name: 'c', status: 'REJECTED', createdAt: first }),
        tpl({ name: 'c', language: 'ar', createdAt: later }),
      ],
    });
    const drafts = await list(t.service, { status: ['draft'], sort: 'name' });
    expect(drafts.groups.map((g) => g.name)).toEqual(['a', 'b']);
    const active = await list(t.service, { status: ['active'] });
    expect(active.groups).toEqual([]);
  });

  it('language filter matches any language of the group', async () => {
    const t = build({
      templates: [
        tpl({ name: 'box' }),
        tpl({ name: 'box', language: 'ar', createdAt: new Date('2026-12-02') }),
        tpl({ name: 'other' }),
      ],
    });
    const out = await list(t.service, { language: ['ar'] });
    expect(out.groups.map((g) => g.name)).toEqual(['box']);
    expect(out.groups[0].languages.map((l) => l.language)).toEqual([
      'en_US',
      'ar',
    ]);
  });

  it('a language filter in hyphen form matches the stored Meta form', async () => {
    const t = build({
      templates: [tpl({ name: 'box' }), tpl({ name: 'other', language: 'ar' })],
    });
    const out = await list(t.service, { language: ['en-US'] });
    expect(out.groups.map((g) => g.name)).toEqual(['box']);
  });

  it('q matches title and body, case-insensitive', async () => {
    const t = build({
      templates: [
        tpl({ name: 'by_title', title: 'Weekend BOX' }),
        tpl({
          name: 'by_spec_body',
          spec: { body: { text: 'Your Weekend box is here' } } as never,
        }),
        tpl({
          name: 'by_component_body',
          components: [{ type: 'BODY', text: 'the WEEKEND box' }],
        }),
        tpl({ name: 'weekend_box_name' }),
        tpl({ name: 'unrelated' }),
      ],
    });
    const out = await list(t.service, { q: '  weekend   ', sort: 'name' });
    expect(out.groups.map((g) => g.name)).toEqual([
      'by_component_body',
      'by_spec_body',
      'by_title',
      'weekend_box_name',
    ]);
  });

  it('excludes DELETED and PENDING_DELETION groups', async () => {
    const t = build({
      templates: [
        tpl({ name: 'kept' }),
        tpl({ name: 'gone', status: 'DELETED' }),
        tpl({ name: 'going', status: 'PENDING_DELETION' }),
      ],
    });
    const out = await list(t.service);
    expect(out.groups.map((g) => g.name)).toEqual(['kept']);
    expect(out.counts.all).toBe(1);
  });

  it('reads only the rows of this workspace and WABA', async () => {
    const t = build({
      templates: [
        tpl({ name: 'mine' }),
        tpl({ name: 'theirs', workspaceId: OTHER_WS }),
        tpl({ name: 'other_waba', wabaId: WABA_2 }),
      ],
    });
    const out = await list(t.service);
    expect(out.groups.map((g) => g.name)).toEqual(['mine']);
    const rowsQuery = t.asked.find(
      (a) => a.table === 'whatsapp_message_templates',
    );
    expect(rowsQuery?.params).toEqual([WS, WABA]);
  });

  it('sorts by last edit (default), name, or newest', async () => {
    const t = build({
      templates: [
        tpl({
          name: 'b_old_edit',
          lastEditedAt: new Date('2026-12-02'),
          createdAt: new Date('2026-12-01'),
        }),
        tpl({
          name: 'a_new_edit',
          lastEditedAt: new Date('2026-12-10'),
          createdAt: new Date('2026-11-01'),
        }),
        tpl({
          name: 'c_mid',
          lastEditedAt: new Date('2026-12-05'),
          createdAt: new Date('2026-12-03'),
        }),
      ],
    });
    const names = async (sort?: ListTemplatesQuery['sort']) =>
      (await list(t.service, { sort })).groups.map((g) => g.name);
    expect(await names()).toEqual(['a_new_edit', 'c_mid', 'b_old_edit']);
    expect(await names('edited')).toEqual([
      'a_new_edit',
      'c_mid',
      'b_old_edit',
    ]);
    expect(await names('name')).toEqual(['a_new_edit', 'b_old_edit', 'c_mid']);
    expect(await names('newest')).toEqual([
      'c_mid',
      'b_old_edit',
      'a_new_edit',
    ]);
  });

  it('defaults to the first account by name; unknown wabaId → WABA_NOT_FOUND', async () => {
    const t = build(
      {
        templates: [
          tpl({ name: 'in_1' }),
          tpl({ name: 'in_2', wabaId: WABA_2 }),
        ],
        states: [
          freshState({ wabaId: WABA, name: 'Zeta Bakery' }),
          freshState({ wabaId: WABA_2, name: 'Acme Coffee' }),
        ],
      },
      [
        { wabaId: WABA, channels: [channel(41, WABA)] },
        { wabaId: WABA_2, channels: [channel(42, WABA_2)] },
      ],
    );
    const out = await list(t.service);
    expect(out.wabaId).toBe(WABA_2);
    expect(out.groups.map((g) => g.name)).toEqual(['in_2']);

    const chosen = await list(t.service, { wabaId: WABA });
    expect(chosen.groups.map((g) => g.name)).toEqual(['in_1']);

    expect(await codeOf(list(t.service, { wabaId: 'nope' }))).toEqual({
      status: 404,
      code: 'WABA_NOT_FOUND',
    });
  });

  it('no account → wabaId null and zero counts', async () => {
    const t = build({ templates: [tpl()] }, []);
    const out = await list(t.service);
    expect(out).toEqual({
      wabaId: null,
      groups: [],
      counts: {
        all: 0,
        active: 0,
        in_review: 0,
        rejected: 0,
        paused: 0,
        draft: 0,
        disabled: 0,
      },
      sync: { lastSyncedAt: null, error: null, stale: false },
    });
    expect(t.sync.syncWaba).not.toHaveBeenCalled();
    expect(t.asked).toEqual([]);
  });
});

// ================================================================= accounts

describe('TemplateReadService.listAccounts', () => {
  it('accounts: one per WABA, numbers labelled by nickname, ordered by name', async () => {
    const error = { message: 'Couldn’t reach Meta.', at: NOW.toISOString() };
    const t = build(
      {
        states: [
          freshState({ wabaId: 'w-b', name: 'Beta' }),
          freshState({
            wabaId: 'w-a',
            name: 'Alpha',
            templateCount: null,
            templateLimit: null,
            lastSyncedAt: null,
            lastSyncError: error,
          }),
          // Another workspace's state of the same WABA is not read.
          freshState({ workspaceId: OTHER_WS, wabaId: 'w-c', name: 'AAA' }),
        ],
      },
      [
        {
          wabaId: 'w-b',
          channels: [
            channel(41, 'w-b', { nickname: 'Elm St', displayName: 'Elm St' }),
            channel(43, 'w-b', { metadata: { wabaId: 'w-b' } }),
          ],
        },
        { wabaId: 'w-c', channels: [channel(44, 'w-c')] },
        { wabaId: 'w-a', channels: [channel(42, 'w-a')] },
      ],
    );
    const { accounts } = await t.service.listAccounts(WS);
    expect(accounts.map((a) => a.wabaId)).toEqual(['w-a', 'w-b', 'w-c']);
    expect(accounts[0]).toEqual({
      wabaId: 'w-a',
      name: 'Alpha',
      templateCount: null,
      templateLimit: null,
      numbers: [
        {
          channelId: 42,
          displayPhoneNumber: '+1 555 0142',
          label: 'Number 42',
        },
      ],
      sync: { lastSyncedAt: null, error },
    });
    expect(accounts[1]).toMatchObject({
      name: 'Beta',
      templateCount: 10,
      templateLimit: 250,
      numbers: [
        { channelId: 41, displayPhoneNumber: '+1 555 0141', label: 'Elm St' },
        { channelId: 43, displayPhoneNumber: null, label: 'Number 43' },
      ],
    });
    // No state row: name null, sorted last.
    expect(accounts[2]).toMatchObject({
      wabaId: 'w-c',
      name: null,
      sync: { lastSyncedAt: null, error: null },
    });
  });

  it('no WhatsApp number → an empty list and no state query', async () => {
    const t = build({}, []);
    expect(await t.service.listAccounts(WS)).toEqual({ accounts: [] });
    expect(t.asked).toEqual([]);
  });
});

// =================================================================== detail

describe('TemplateReadService.getGroup', () => {
  it('detail lists the group’s drafts with its Meta languages, primary first', async () => {
    const en = tpl({ createdAt: new Date('2026-12-01'), title: null });
    const ar = draft({ language: 'ar', createdAt: new Date('2026-12-03') });
    const fr = tpl({
      language: 'fr',
      createdAt: new Date('2026-12-02'),
      title: 'Weekend box',
    });
    const t = build({
      templates: [
        ar,
        fr,
        en,
        tpl({
          language: 'de',
          status: 'DELETED',
          createdAt: new Date('2026-11-01'),
        }),
        tpl({ name: 'another' }),
        tpl({ workspaceId: OTHER_WS, language: 'es' }),
      ],
      states: [freshState()],
    });
    const out = await t.service.getGroup(WS, ar.id, MANAGER, NOW);
    expect(out).toMatchObject({
      key: `${WABA}:weekend_box`,
      wabaId: WABA,
      name: 'weekend_box',
      title: 'Weekend box',
      account: { wabaId: WABA, name: 'Daybreak Coffee' },
    });
    expect(out.languages.map((l) => l.language)).toEqual(['en_US', 'fr', 'ar']);
    expect(out.languages[2]).toMatchObject({
      uiStatus: 'draft',
      canSend: false,
    });
  });

  it('a nameless draft is a group of its own', async () => {
    const mine = draft({ name: '' });
    const t = build({ templates: [mine, draft({ name: '' })] });
    const out = await t.service.getGroup(WS, mine.id, MANAGER, NOW);
    expect(out.key).toBe(`${WABA}:~${mine.id}`);
    expect(out.languages.map((l) => l.id)).toEqual([mine.id]);
    expect(out.account).toEqual({ wabaId: WABA, name: null });
  });

  it('History per language with its actor; edit quota from counted edits', async () => {
    const row = tpl({ lastEditedByUserId: SARA, lastEditedAt: NOW });
    const t = build({
      templates: [row],
      users: [
        { id: SARA, name: 'Sara Ahmed', email: 'sara@x.com', avatarUrl: null },
        {
          id: OMAR,
          name: null,
          email: 'omar@x.com',
          avatarUrl: 'https://a/o.png',
        },
      ],
      events: [
        {
          templateId: row.id,
          workspaceId: WS,
          type: 'edited',
          fromStatus: 'APPROVED',
          toStatus: 'PENDING',
          data: { countsTowardQuota: true },
          actorUserId: OMAR,
          createdAt: new Date(NOW.getTime() - 60 * 60 * 1000),
        },
        {
          templateId: row.id,
          workspaceId: WS,
          type: 'edited',
          fromStatus: 'APPROVED',
          toStatus: 'PENDING',
          data: {},
          actorUserId: OMAR,
          createdAt: new Date(NOW.getTime() - 2 * 60 * 60 * 1000),
        },
        // Another workspace's event on the same id is never read.
        {
          templateId: row.id,
          workspaceId: OTHER_WS,
          type: 'edited',
          fromStatus: null,
          toStatus: null,
          data: { countsTowardQuota: true },
          actorUserId: OMAR,
          createdAt: new Date(NOW.getTime() - 10 * 60 * 1000),
        },
      ],
    });
    const out = await t.service.getGroup(WS, row.id, MANAGER, NOW);
    const [lang] = out.languages;
    expect(lang.editQuota).toEqual({
      dayLeft: 0,
      monthLeft: 9,
      nextEditAt: new Date(NOW.getTime() + 23 * 60 * 60 * 1000).toISOString(),
    });
    expect(lang.lastEditedBy).toEqual({
      id: SARA,
      name: 'Sara Ahmed',
      avatarUrl: null,
    });
    const actors = lang.history.map((h) => h.actor?.name ?? null);
    expect(actors).toContain('omar');
  });

  it('a row of another workspace is TEMPLATE_NOT_FOUND', async () => {
    const theirs = tpl({ workspaceId: OTHER_WS });
    const t = build({ templates: [theirs] });
    expect(await codeOf(t.service.getGroup(WS, theirs.id, GUEST, NOW))).toEqual(
      { status: 404, code: 'TEMPLATE_NOT_FOUND' },
    );
  });
});

describe('TemplateReadService.getLanguageDetail', () => {
  it('one language with the viewer’s rights', async () => {
    const row = tpl();
    const t = build({ templates: [row, tpl({ language: 'ar' })] });
    const out = await t.service.getLanguageDetail(WS, row.id, GUEST, NOW);
    expect(out).toMatchObject({
      id: row.id,
      language: 'en_US',
      canEdit: { ok: false, reason: 'NO_ACCESS' },
      canSend: true,
      editQuota: { dayLeft: 1, monthLeft: 10, nextEditAt: null },
    });
  });
});

describe('TemplateReadService.findRowInWorkspace', () => {
  it('findRowInWorkspace: foreign or DELETED row → TEMPLATE_NOT_FOUND; own row returned', async () => {
    const own = tpl();
    const foreign = tpl({ workspaceId: OTHER_WS });
    const deleted = tpl({ status: 'DELETED' });
    const deletedLower = tpl({
      status: 'deleted' as string as WhatsAppMessageTemplate['status'],
    });
    const pending = tpl({ status: 'PENDING_DELETION' });
    const t = build({
      templates: [own, foreign, deleted, deletedLower, pending],
    });

    expect(await t.service.findRowInWorkspace(WS, own.id)).toBe(own);
    // Being deleted is still readable (it shows as archived).
    expect(await t.service.findRowInWorkspace(WS, pending.id)).toBe(pending);
    for (const id of [foreign.id, deleted.id, deletedLower.id, uid()]) {
      expect(await codeOf(t.service.findRowInWorkspace(WS, id))).toEqual({
        status: 404,
        code: 'TEMPLATE_NOT_FOUND',
      });
    }
  });

  it('an id that is not a uuid never reaches the database', async () => {
    const t = build({ templates: [] });
    expect(await codeOf(t.service.findRowInWorkspace(WS, 'abc'))).toEqual({
      status: 404,
      code: 'TEMPLATE_NOT_FOUND',
    });
    expect(t.asked).toEqual([]);
  });
});

describe('TemplateReadService.presentCtx', () => {
  it('presentCtx loads users, places and the workspace zone once each', async () => {
    const t = build({
      users: [
        { id: SARA, name: '  ', email: 'sara@x.com', avatarUrl: null },
        {
          id: OMAR,
          name: 'Omar',
          email: 'deleted+abc@deleted.invalid',
          avatarUrl: null,
        },
      ],
      places: [
        {
          id: 'p1',
          workspaceId: WS,
          name: 'Elm St',
          address: '1 Elm St',
        },
        { id: 'p2', workspaceId: OTHER_WS, name: 'No', address: 'No' },
      ],
      workspaces: [{ id: WS, timezone: 'Asia/Karachi' }],
    });
    const rows = [
      tpl({ lastEditedByUserId: SARA, lastSentByUserId: OMAR }),
      tpl({ lastEditedByUserId: SARA }),
      tpl({ lastSentByUserId: OMAR }),
    ];
    const ctx = await t.service.presentCtx(WS, rows, MANAGER, NOW);
    expect(t.asked.map((a) => a.table).sort()).toEqual([
      'users',
      'whatsapp_saved_places',
      'workspace',
    ]);
    expect(t.asked.find((a) => a.table === 'users')?.params).toEqual([
      SARA,
      OMAR,
    ]);
    expect(ctx.users.get(SARA)).toEqual({
      id: SARA,
      name: 'sara',
      avatarUrl: null,
    });
    expect(ctx.users.get(OMAR)?.name).toBe('Deleted user');
    expect([...ctx.places.entries()]).toEqual([
      ['p1', { name: 'Elm St', address: '1 Elm St' }],
    ]);
    expect(ctx).toMatchObject({
      viewer: MANAGER,
      timeZone: 'Asia/Karachi',
      now: NOW,
    });
  });

  it('timeZone UTC when the workspace has none or an unknown one; no users query when no one is named', async () => {
    const none = build({});
    const ctx = await none.service.presentCtx(WS, [tpl()], GUEST, NOW);
    expect(ctx.timeZone).toBe('UTC');
    expect(none.asked.map((a) => a.table)).not.toContain('users');

    const bad = build({ workspaces: [{ id: WS, timezone: 'Mars/Olympus' }] });
    expect((await bad.service.presentCtx(WS, [], GUEST, NOW)).timeZone).toBe(
      'UTC',
    );
  });
});

describe('TemplateReadService · network', () => {
  it('never reaches the network', () => {
    expect(mockFetchCalls.n).toBe(0);
    expect(mockUndiciCalls.n).toBe(0);
  });
});
