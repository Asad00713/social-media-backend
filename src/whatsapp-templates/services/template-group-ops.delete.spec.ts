import type { HttpException } from '@nestjs/common';

// The real Graph client runs over a stubbed global fetch, so the delete URL
// is asserted as Meta would receive it. undici is stubbed too and must never
// be reached.
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: jest.fn(() =>
    Promise.reject(new Error('undici fetch is stubbed in this spec')),
  ),
}));

import { fetch as undiciFetch } from 'undici';
import { whatsappGraphBase } from '../../channels/services/meta-graph';
import { TemplateGraphClient } from '../meta/template-graph.client';
import { templateError } from '../whatsapp-template-errors';
import { TemplateGroupOpsService } from './template-group-ops.service';

const WS = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';
const AR = '44444444-4444-4444-8444-444444444444';
const FR = '55555555-5555-4555-8555-555555555555';
const GONE = '66666666-6666-4666-8666-666666666666';
const GOING = '77777777-7777-4777-8777-777777777777';
const WABA = '1234';
const TOKEN = 'EAAG-channel-token';
const NOW = new Date('2026-12-15T10:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const APPROVED_AT = new Date('2026-11-01T00:00:00.000Z');

const undici = undiciFetch as unknown as jest.Mock;
let fetchSpy: jest.SpyInstance;

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function rowOf(over: Record<string, unknown> = {}) {
  return {
    id: ID,
    workspaceId: WS,
    wabaId: WABA,
    metaTemplateId: '1' as string | null,
    name: 'weekend_box',
    language: 'en_US',
    status: 'APPROVED',
    firstApprovedAt: APPROVED_AT as Date | null,
    ...over,
  };
}

/** APPROVED en_US (ever approved), PENDING ar (never approved), DRAFT fr. */
function weekendBoxGroup() {
  return [
    rowOf(),
    rowOf({
      id: AR,
      language: 'ar',
      status: 'PENDING',
      metaTemplateId: '2',
      firstApprovedAt: null,
    }),
    rowOf({
      id: FR,
      language: 'fr',
      status: 'DRAFT',
      metaTemplateId: null,
      firstApprovedAt: null,
    }),
  ];
}

function setup(
  o: {
    row?: ReturnType<typeof rowOf> | null;
    group?: ReturnType<typeof rowOf>[];
  } = {},
) {
  const tx = { name: 'tx' };
  const db = {
    transaction: jest.fn((fn: (t: unknown) => Promise<unknown>) => fn(tx)),
  };
  const repo = {
    findGroupRows: jest.fn().mockResolvedValue(o.group ?? [rowOf()]),
    deleteRows: jest.fn().mockResolvedValue(undefined),
    deleteDraftRows: jest.fn().mockResolvedValue(0),
  };
  const row = o.row === undefined ? rowOf() : o.row;
  const reads = {
    findRowInWorkspace: jest.fn(() =>
      row
        ? Promise.resolve(row)
        : Promise.reject(templateError('TEMPLATE_NOT_FOUND')),
    ),
  };
  const drafts = { deleteDraft: jest.fn().mockResolvedValue(undefined) };
  const names = { addLock: jest.fn().mockResolvedValue(undefined) };
  const wabas = {
    resolveActing: jest.fn().mockResolvedValue({
      channelId: 41,
      accessToken: TOKEN,
      phoneNumberIds: ['p1'],
    }),
  };
  const service = new TemplateGroupOpsService(
    db as never,
    repo as never,
    reads as never,
    drafts as never,
    names as never,
    wabas as never,
    new TemplateGraphClient(),
    { record: jest.fn() } as never,
  );
  return { db, tx, repo, reads, drafts, names, wabas, service };
}

/** The rejection's HTTP status and §5.0 body. */
async function refusal(p: Promise<unknown>) {
  const err = (await p.then(
    () => {
      throw new Error('expected a refusal');
    },
    (e: unknown) => e,
  )) as HttpException;
  return { status: err.getStatus(), body: err.getResponse() as any };
}

/** Every Graph call: URL, method and the bearer token. */
function graphCalls() {
  return fetchSpy.mock.calls.map(([url, init]: [string, RequestInit]) => ({
    url,
    method: init.method,
    auth: (init.headers as Record<string, string>).Authorization,
  }));
}

const lock = (language: string) => ({
  wabaId: WABA,
  name: 'weekend_box',
  language,
  lockedUntil: new Date(NOW.getTime() + 30 * DAY_MS),
  source: 'deleted_here',
});

beforeEach(() => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
  });
  fetchSpy = jest
    .spyOn(global, 'fetch')
    .mockImplementation(() => Promise.resolve(reply({ success: true })));
  undici.mockClear();
});

afterEach(() => {
  // Never a name-only delete: it would remove every language of the name at
  // Meta, including ones this workspace does not hold.
  for (const [url] of fetchSpy.mock.calls as [string][]) {
    expect(new URL(url).searchParams.get('hsm_id')).toMatch(/^\d+$/);
  }
  jest.useRealTimers();
  fetchSpy.mockRestore();
  jest.restoreAllMocks();
  expect(undici).not.toHaveBeenCalled();
});

describe('TemplateGroupOpsService.delete', () => {
  // ---------------------------------------------------------- language

  it('a draft, scope=language: deleted locally, zero Graph calls', async () => {
    const s = setup({
      row: rowOf({ status: 'DRAFT', metaTemplateId: null }),
    });
    await s.service.delete(WS, ID, 'language');
    expect(s.drafts.deleteDraft).toHaveBeenCalledWith(WS, ID);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(s.wabas.resolveActing).not.toHaveBeenCalled();
    expect(s.names.addLock).not.toHaveBeenCalled();
  });

  it('SUBMITTING, scope=language: 409 NOT_A_DRAFT, no Graph call, nothing deleted', async () => {
    const s = setup({
      row: rowOf({ status: 'SUBMITTING', metaTemplateId: null }),
    });
    const r = await refusal(s.service.delete(WS, ID, 'language'));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('NOT_A_DRAFT');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(s.drafts.deleteDraft).not.toHaveBeenCalled();
    expect(s.repo.deleteRows).not.toHaveBeenCalled();
  });

  it('an ever-approved Meta row, scope=language: DELETE ?name=weekend_box&hsm_id=1 first, then the row and a deleted_here lock for 30 days', async () => {
    const s = setup();

    await s.service.delete(WS, ID, 'language');

    expect(s.wabas.resolveActing).toHaveBeenCalledWith(WS, WABA);
    expect(graphCalls()).toEqual([
      {
        url: `${whatsappGraphBase()}/${WABA}/message_templates?name=weekend_box&hsm_id=1`,
        method: 'DELETE',
        auth: `Bearer ${TOKEN}`,
      },
    ]);
    expect(s.repo.deleteRows).toHaveBeenCalledWith(s.tx, [ID]);
    expect(s.names.addLock).toHaveBeenCalledWith(s.tx, lock('en_US'));
    // Meta first, local after.
    expect(fetchSpy.mock.invocationCallOrder[0]).toBeLessThan(
      s.repo.deleteRows.mock.invocationCallOrder[0],
    );
  });

  it('a Meta row never approved, scope=language: deleted at Meta and locally, no lock', async () => {
    const s = setup({
      row: rowOf({ status: 'REJECTED', firstApprovedAt: null }),
    });
    await s.service.delete(WS, ID, 'language');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(s.repo.deleteRows).toHaveBeenCalledWith(s.tx, [ID]);
    expect(s.names.addLock).not.toHaveBeenCalled();
  });

  it('a DISABLED row, scope=language: 409 DISABLED_UNDELETABLE before any Graph call', async () => {
    const s = setup({ row: rowOf({ status: 'DISABLED' }) });
    const r = await refusal(s.service.delete(WS, ID, 'language'));
    expect(r.status).toBe(409);
    expect(r.body).toEqual({
      statusCode: 409,
      code: 'DISABLED_UNDELETABLE',
      message: 'Meta doesn’t allow deleting a disabled template.',
      details: { languages: ['en_US'] },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(s.repo.deleteRows).not.toHaveBeenCalled();
  });

  it.each(['PENDING_DELETION', 'DELETED'])(
    'a %s row → 404 TEMPLATE_NOT_FOUND (hidden, being deleted at Meta); no Graph call, nothing deleted',
    async (status) => {
      for (const scope of ['language', 'all'] as const) {
        const s = setup({ row: rowOf({ status }) });
        const r = await refusal(s.service.delete(WS, ID, scope));
        expect(r.status).toBe(404);
        expect(r.body.code).toBe('TEMPLATE_NOT_FOUND');
        expect(s.repo.findGroupRows).not.toHaveBeenCalled();
        expect(s.repo.deleteRows).not.toHaveBeenCalled();
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it('Meta answers the language delete 2xx { success: false } → 422 META_REJECTED_REQUEST; nothing local changes', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(reply({ success: false })),
    );
    const s = setup();
    const r = await refusal(s.service.delete(WS, ID, 'language'));
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('META_REJECTED_REQUEST');
    expect(s.db.transaction).not.toHaveBeenCalled();
    expect(s.repo.deleteRows).not.toHaveBeenCalled();
    expect(s.names.addLock).not.toHaveBeenCalled();
  });

  it('Meta 190 on a language delete → 409 META_TOKEN_INVALID; nothing local changes', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        reply(
          { error: { message: 'Session expired', code: 190, fbtrace_id: 'A' } },
          401,
        ),
      ),
    );
    const s = setup();
    const r = await refusal(s.service.delete(WS, ID, 'language'));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('META_TOKEN_INVALID');
    expect(s.db.transaction).not.toHaveBeenCalled();
    expect(s.repo.deleteRows).not.toHaveBeenCalled();
    expect(s.names.addLock).not.toHaveBeenCalled();
  });

  it('no answer from Meta → 503 META_UNAVAILABLE; nothing local changes', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.reject(new TypeError('fetch failed')),
    );
    const s = setup();
    const r = await refusal(s.service.delete(WS, ID, 'language'));
    expect(r.status).toBe(503);
    expect(r.body.code).toBe('META_UNAVAILABLE');
    expect(s.repo.deleteRows).not.toHaveBeenCalled();
  });

  it('no active number for the WABA → 409 NO_ACTIVE_CHANNEL, no Graph call, nothing deleted', async () => {
    const s = setup();
    s.wabas.resolveActing.mockRejectedValue(
      templateError('NO_ACTIVE_CHANNEL', { details: { wabaId: WABA } }),
    );
    const r = await refusal(s.service.delete(WS, ID, 'language'));
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({
      code: 'NO_ACTIVE_CHANNEL',
      details: { wabaId: WABA },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(s.repo.deleteRows).not.toHaveBeenCalled();
  });

  it('a row of another workspace (or missing) → 404 TEMPLATE_NOT_FOUND, nothing called', async () => {
    const s = setup({ row: null });
    const r = await refusal(s.service.delete(WS, ID, 'all'));
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('TEMPLATE_NOT_FOUND');
    expect(s.repo.findGroupRows).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // --------------------------------------------------------------- all

  it('scope=all: one DELETE ?name=&hsm_id= per owned language, never a name-only delete; Meta rows then drafts (DRAFT-only WHERE) go, one lock per ever-approved language', async () => {
    const s = setup({ group: weekendBoxGroup() });

    await s.service.delete(WS, ID, 'all');

    expect(s.repo.findGroupRows).toHaveBeenCalledWith(
      expect.anything(),
      WS,
      WABA,
      'weekend_box',
    );
    expect(s.wabas.resolveActing).toHaveBeenCalledTimes(1);
    expect(graphCalls()).toEqual([
      {
        url: `${whatsappGraphBase()}/${WABA}/message_templates?name=weekend_box&hsm_id=1`,
        method: 'DELETE',
        auth: `Bearer ${TOKEN}`,
      },
      {
        url: `${whatsappGraphBase()}/${WABA}/message_templates?name=weekend_box&hsm_id=2`,
        method: 'DELETE',
        auth: `Bearer ${TOKEN}`,
      },
    ]);
    expect(graphCalls().map((c) => c.url)).not.toContain(
      `${whatsappGraphBase()}/${WABA}/message_templates?name=weekend_box`,
    );
    expect(s.repo.deleteRows).toHaveBeenCalledWith(s.tx, [ID, AR]);
    // The draft goes only while still a draft (no race with a submit claim).
    expect(s.repo.deleteDraftRows).toHaveBeenCalledWith(s.tx, [FR]);
    expect(s.names.addLock.mock.calls).toEqual([[s.tx, lock('en_US')]]);
    expect(s.drafts.deleteDraft).not.toHaveBeenCalled();
    // Meta first, local after.
    expect(fetchSpy.mock.invocationCallOrder[1]).toBeLessThan(
      s.repo.deleteRows.mock.invocationCallOrder[0],
    );
  });

  it('scope=all takes every name lock, in language order, before it deletes any row (the sync takes lock then row)', async () => {
    // Held in en_US, fr and ar order; every one ever approved.
    const group = [
      rowOf({ metaTemplateId: '1' }),
      rowOf({ id: FR, language: 'fr', metaTemplateId: '3' }),
      rowOf({ id: AR, language: 'ar', metaTemplateId: '2' }),
    ];
    const s = setup({ group });

    await s.service.delete(WS, ID, 'all');

    expect(s.names.addLock.mock.calls).toEqual([
      [s.tx, lock('ar')],
      [s.tx, lock('en_US')],
      [s.tx, lock('fr')],
    ]);
    const lastLock = Math.max(...s.names.addLock.mock.invocationCallOrder);
    expect(lastLock).toBeLessThan(
      s.repo.deleteRows.mock.invocationCallOrder[0],
    );
    expect(lastLock).toBeLessThan(
      s.repo.deleteDraftRows.mock.invocationCallOrder[0],
    );
  });

  it('scope=all touches only the languages this workspace holds: a language at Meta it does not track is never addressed', async () => {
    // Meta holds weekend_box in en_US, ar and es (id 3); this workspace only
    // tracks en_US and ar. es must survive: only owned hsm_ids are sent.
    const s = setup({ group: weekendBoxGroup().slice(0, 2) });

    await s.service.delete(WS, ID, 'all');

    const ids = graphCalls().map((c) =>
      new URL(c.url).searchParams.get('hsm_id'),
    );
    expect(ids).toEqual(['1', '2']);
    expect(ids).not.toContain('3');
  });

  it('scope=all leaves hidden rows alone: DELETED and PENDING_DELETION are neither sent to Meta nor deleted locally', async () => {
    const group = [
      ...weekendBoxGroup(),
      rowOf({
        id: GONE,
        language: 'de',
        status: 'DELETED',
        metaTemplateId: '4',
      }),
      rowOf({
        id: GOING,
        language: 'it',
        status: 'PENDING_DELETION',
        metaTemplateId: '5',
      }),
    ];
    const s = setup({ group });

    await s.service.delete(WS, ID, 'all');

    const ids = graphCalls().map((c) =>
      new URL(c.url).searchParams.get('hsm_id'),
    );
    expect(ids).toEqual(['1', '2']);
    expect(s.repo.deleteRows).toHaveBeenCalledWith(s.tx, [ID, AR]);
    expect(s.repo.deleteDraftRows).toHaveBeenCalledWith(s.tx, [FR]);
    const touched = [
      ...s.repo.deleteRows.mock.calls.flatMap((c) => c[1] as string[]),
      ...s.repo.deleteDraftRows.mock.calls.flatMap((c) => c[1] as string[]),
    ];
    expect(touched).not.toContain(GONE);
    expect(touched).not.toContain(GOING);
  });

  it('scope=all, partial failure: en_US deleted at Meta goes locally with its lock; ar refused stays, as do the drafts; 422 with details.failedLanguages', async () => {
    fetchSpy.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('hsm_id=2')
          ? reply(
              {
                error: {
                  message: 'Invalid parameter',
                  code: 100,
                  error_user_msg: 'Template is in use.',
                },
              },
              400,
            )
          : reply({ success: true }),
      ),
    );
    const s = setup({ group: weekendBoxGroup() });

    const r = await refusal(s.service.delete(WS, ID, 'all'));

    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({
      code: 'META_REJECTED_REQUEST',
      message: 'Meta didn’t accept this template: Template is in use.',
      details: { failedLanguages: ['ar'], metaCode: 100 },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(s.repo.deleteRows).toHaveBeenCalledTimes(1);
    expect(s.repo.deleteRows).toHaveBeenCalledWith(s.tx, [ID]);
    expect(s.repo.deleteDraftRows).toHaveBeenCalledWith(s.tx, []);
    expect(s.names.addLock.mock.calls).toEqual([[s.tx, lock('en_US')]]);
  });

  it('scope=all where Meta answers 2xx { success: false } for a language → that language counts as refused (META_REJECTED_REQUEST)', async () => {
    fetchSpy.mockImplementation((url: string) =>
      Promise.resolve(reply({ success: !url.endsWith('hsm_id=1') })),
    );
    const s = setup({ group: weekendBoxGroup() });

    const r = await refusal(s.service.delete(WS, ID, 'all'));

    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({
      code: 'META_REJECTED_REQUEST',
      details: { failedLanguages: ['en_US'] },
    });
    expect(s.repo.deleteRows).toHaveBeenCalledWith(s.tx, [AR]);
    expect(s.names.addLock).not.toHaveBeenCalled();
  });

  it('scope=all with a DISABLED language: 409 DISABLED_UNDELETABLE { languages } before any Meta call', async () => {
    const group = weekendBoxGroup();
    group[1] = { ...group[1], status: 'DISABLED' };
    const s = setup({ group });

    const r = await refusal(s.service.delete(WS, ID, 'all'));

    expect(r.status).toBe(409);
    expect(r.body).toEqual({
      statusCode: 409,
      code: 'DISABLED_UNDELETABLE',
      message: 'Meta doesn’t allow deleting a disabled template.',
      details: { languages: ['ar'] },
    });
    expect(s.wabas.resolveActing).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(s.repo.deleteRows).not.toHaveBeenCalled();
  });

  it('scope=all with a language being submitted: 409 NOT_A_DRAFT, no Graph call', async () => {
    const group = weekendBoxGroup();
    group[2] = { ...group[2], status: 'SUBMITTING' };
    const s = setup({ group });
    const r = await refusal(s.service.delete(WS, ID, 'all'));
    expect(r.body.code).toBe('NOT_A_DRAFT');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(s.repo.deleteRows).not.toHaveBeenCalled();
  });

  it('scope=all on a group of drafts only: zero Graph calls, every draft deleted, no lock', async () => {
    const drafts = weekendBoxGroup().map((r) => ({
      ...r,
      status: 'DRAFT',
      metaTemplateId: null,
      firstApprovedAt: null,
    }));
    const s = setup({ row: drafts[0], group: drafts });

    await s.service.delete(WS, ID, 'all');

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(s.wabas.resolveActing).not.toHaveBeenCalled();
    expect(s.repo.deleteRows).toHaveBeenCalledWith(s.tx, []);
    expect(s.repo.deleteDraftRows).toHaveBeenCalledWith(s.tx, [ID, AR, FR]);
    expect(s.names.addLock).not.toHaveBeenCalled();
  });

  it('scope=all on a draft with no name yet behaves as scope=language', async () => {
    const s = setup({
      row: rowOf({ status: 'DRAFT', name: '', metaTemplateId: null }),
    });
    await s.service.delete(WS, ID, 'all');
    expect(s.repo.findGroupRows).not.toHaveBeenCalled();
    expect(s.drafts.deleteDraft).toHaveBeenCalledWith(WS, ID);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('Meta refuses every language of the group (100) → 422 META_REJECTED_REQUEST with both failedLanguages; nothing local changes', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        reply(
          {
            error: {
              message: 'Invalid parameter',
              code: 100,
              error_user_msg: 'Template not found.',
            },
          },
          400,
        ),
      ),
    );
    const s = setup({ group: weekendBoxGroup() });
    const r = await refusal(s.service.delete(WS, ID, 'all'));
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({
      code: 'META_REJECTED_REQUEST',
      message: 'Meta didn’t accept this template: Template not found.',
      details: { failedLanguages: ['en_US', 'ar'] },
    });
    expect(s.db.transaction).not.toHaveBeenCalled();
    expect(s.repo.deleteRows).not.toHaveBeenCalled();
    expect(s.repo.deleteDraftRows).not.toHaveBeenCalled();
    expect(s.names.addLock).not.toHaveBeenCalled();
  });
});
