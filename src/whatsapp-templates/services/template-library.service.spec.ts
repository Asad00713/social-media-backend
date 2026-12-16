import type { HttpException } from '@nestjs/common';

// The real Graph client runs over a stubbed global fetch, so the library
// list, the create and the read-back are asserted as Meta would receive them.
// undici is stubbed too and must never be reached.
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: jest.fn(() =>
    Promise.reject(new Error('undici fetch is stubbed in this spec')),
  ),
}));

import { fetch as undiciFetch } from 'undici';
import { whatsappGraphBase } from '../../channels/services/meta-graph';
import { whatsappWabaStates } from '../../drizzle/schema/whatsapp-template-records.schema';
import { workspace } from '../../drizzle/schema/workspace.schema';
import type { UseLibraryTemplateDto } from '../dto/use-library-template.dto';
import { libraryListItem } from '../lib/library-template';
import {
  ADDRESS_UPDATE,
  LIBRARY_PAGE_NO_SUMMARY,
  VERIFY_CODE,
} from '../lib/library-template.fixture';
import { TemplateGraphClient } from '../meta/template-graph.client';
import { TemplateLibraryService } from './template-library.service';
import { TemplateWritesService } from './template-writes.service';

const WS = '11111111-1111-4111-8111-111111111111';
const CLAIM_ID = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const WABA = '1234';
const META_ID = '784120339012';
const TOKEN = 'EAAG-channel-token';
const NOW = new Date('2026-12-15T10:00:00.000Z');

const undici = undiciFetch as unknown as jest.Mock;
let fetchSpy: jest.SpyInstance;

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Meta's row as `getTemplate` reads it back after the create. */
const CREATED_ROW = {
  id: META_ID,
  name: 'account_ready',
  language: 'en_US',
  status: 'APPROVED',
  category: 'UTILITY',
  parameter_format: 'POSITIONAL',
  components: [
    {
      type: 'BODY',
      text: 'Hi {{1}}, your account is ready.',
      example: { body_text: [['Pablo']] },
    },
    {
      type: 'BUTTONS',
      buttons: [
        {
          type: 'URL',
          text: 'Verify account',
          url: 'https://daybreak.co/verify',
        },
      ],
    },
  ],
};

const DETAIL = { id: CLAIM_ID, status: 'APPROVED' };

const USE: UseLibraryTemplateDto = {
  wabaId: WABA,
  libraryTemplateName: 'account_creation_confirmation',
  name: 'account_ready',
  language: 'en_US',
  category: 'UTILITY',
  buttonInputs: [
    {
      type: 'URL',
      url: { baseUrl: 'https://daybreak.co/verify', urlSuffixExample: null },
    },
  ],
};

/** A drizzle stand-in: the time zone and WABA counts read; `transaction` runs its body. */
function fakeDb(counts: { count: number | null; limit: number | null }) {
  const tx = { name: 'tx' };
  const db = {
    transaction: jest.fn((fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    select: jest.fn(() => {
      let table: unknown;
      const chain = {
        from: (t: unknown) => {
          table = t;
          return chain;
        },
        where: () => chain,
        limit: () =>
          Promise.resolve(
            table === workspace
              ? [{ timezone: 'UTC' }]
              : table === whatsappWabaStates
                ? [counts]
                : [],
          ),
      };
      return chain;
    }),
  };
  return { db, tx };
}

/** Meta answers the create, then the read-back, unless a case overrides it. */
function metaAnswers(
  create: () => Promise<Response> = () =>
    Promise.resolve(
      reply({ id: META_ID, status: 'APPROVED', category: 'UTILITY' }),
    ),
  read: () => Promise<Response> = () => Promise.resolve(reply(CREATED_ROW)),
) {
  fetchSpy.mockImplementation((url: string, init?: RequestInit) =>
    init?.method === 'POST' ? create() : read(),
  );
}

function setup(
  o: {
    nameState?: 'available' | 'taken' | 'locked' | 'invalid';
    counts?: { count: number | null; limit: number | null };
  } = {},
) {
  const { db, tx } = fakeDb(o.counts ?? { count: 12, limit: 250 });
  const repo = {
    insertLibraryClaim: jest.fn().mockResolvedValue({ id: CLAIM_ID }),
    storeSubmitted: jest.fn().mockResolvedValue('stored'),
    deleteLibraryClaim: jest.fn().mockResolvedValue(undefined),
    findById: jest.fn().mockResolvedValue({ id: CLAIM_ID }),
  };
  const reads = {
    getLanguageDetail: jest.fn().mockResolvedValue(DETAIL),
  };
  const names = {
    check: jest.fn().mockResolvedValue({
      name: 'account_ready',
      state: o.nameState ?? 'available',
      lockedUntil: null,
      taken:
        o.nameState === 'taken'
          ? { groupKey: `${WABA}:account_ready`, languages: ['en_US'] }
          : null,
    }),
    addLock: jest.fn().mockResolvedValue(undefined),
  };
  const wabas = {
    resolveActing: jest.fn().mockResolvedValue({
      channelId: 41,
      accessToken: TOKEN,
      phoneNumberIds: ['p1'],
    }),
  };
  const events = { record: jest.fn().mockResolvedValue(undefined) };
  const notifier = { notify: jest.fn().mockResolvedValue(undefined) };
  const graph = new TemplateGraphClient();
  const writes = new TemplateWritesService(
    db as never,
    repo as never,
    reads as never,
    names as never,
    wabas as never,
    events as never,
    {} as never,
    {} as never,
    graph,
    notifier as never,
  );
  const service = new TemplateLibraryService(
    db as never,
    repo as never,
    reads as never,
    names as never,
    wabas as never,
    events as never,
    graph,
    notifier as never,
    writes,
  );
  return { db, tx, repo, reads, names, wabas, events, notifier, service };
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

/** Graph call `i`: URL, method, parsed JSON body and auth header. */
function call(i: number) {
  const [url, init] = fetchSpy.mock.calls[i] as [string, RequestInit];
  return {
    url,
    method: init.method ?? 'GET',
    body: init.body ? (JSON.parse(init.body as string) as unknown) : undefined,
    auth: (init.headers as Record<string, string>).Authorization,
  };
}

beforeEach(() => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
  });
  fetchSpy = jest
    .spyOn(global, 'fetch')
    .mockImplementation(() => Promise.resolve(reply(LIBRARY_PAGE_NO_SUMMARY)));
  undici.mockClear();
});

afterEach(() => {
  jest.useRealTimers();
  fetchSpy.mockRestore();
  jest.restoreAllMocks();
});

describe('TemplateLibraryService.browse', () => {
  it('forwards search, topic, language, after and limit=24 with the acting token; total null when Meta has no summary', async () => {
    const s = setup();

    const page = await s.service.browse(WS, {
      wabaId: WABA,
      category: 'UTILITY',
      language: 'en_US',
      search: 'address',
      topic: 'ORDER_MANAGEMENT',
      after: 'c0',
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const c = call(0);
    expect(c.method).toBe('GET');
    expect(c.auth).toBe(`Bearer ${TOKEN}`);
    const url = new URL(c.url);
    expect(`${url.origin}${url.pathname}`).toBe(
      `${whatsappGraphBase()}/message_template_library`,
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      search: 'address',
      topic: 'ORDER_MANAGEMENT',
      language: 'en_US',
      after: 'c0',
      limit: '24',
    });
    expect(s.wabas.resolveActing).toHaveBeenCalledWith(WS, WABA);

    expect(page.total).toBeNull();
    expect(page.after).toBe('c24');
    // The AUTHENTICATION item of the page is dropped.
    expect(page.items).toEqual([libraryListItem(ADDRESS_UPDATE)]);
    expect(undici).not.toHaveBeenCalled();
  });

  it('total is Meta’s summary.total_count; an AUTHENTICATION browse keeps only those items', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        reply({ ...LIBRARY_PAGE_NO_SUMMARY, summary: { total_count: 20 } }),
      ),
    );
    const s = setup();
    const page = await s.service.browse(WS, {
      wabaId: WABA,
      category: 'AUTHENTICATION',
    });
    expect(page.total).toBe(20);
    expect(page.items.map((i) => i.name)).toEqual(['verify_code_one_tap']);
    expect(page.items[0]).toEqual(libraryListItem(VERIFY_CODE));
    // Nothing optional is sent when it was not asked for.
    expect(Object.fromEntries(new URL(call(0).url).searchParams)).toEqual({
      limit: '24',
    });
  });

  it('an unreadable element is skipped, not fatal', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        reply({ data: ['junk', { body: 'no name' }, ADDRESS_UPDATE] }),
      ),
    );
    const s = setup();
    const page = await s.service.browse(WS, {
      wabaId: WABA,
      category: 'UTILITY',
    });
    expect(page.items.map((i) => i.name)).toEqual(['address_update']);
    expect(page.after).toBeNull();
  });

  it('Meta 190 → 409 META_TOKEN_INVALID', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(reply({ error: { message: 'Expired', code: 190 } }, 401)),
    );
    const s = setup();
    const r = await refusal(
      s.service.browse(WS, { wabaId: WABA, category: 'UTILITY' }),
    );
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('META_TOKEN_INVALID');
  });
});

describe('TemplateLibraryService.use', () => {
  it('creates from the library: library_template_name and the static URL input as Meta takes them', async () => {
    metaAnswers();
    const s = setup();

    await expect(s.service.use(WS, USER, USE)).resolves.toEqual({
      httpStatus: 201,
      body: DETAIL,
    });

    const create = call(0);
    expect(create.method).toBe('POST');
    expect(create.url).toBe(`${whatsappGraphBase()}/${WABA}/message_templates`);
    expect(create.auth).toBe(`Bearer ${TOKEN}`);
    expect(create.body).toEqual({
      name: 'account_ready',
      language: 'en_US',
      category: 'UTILITY',
      library_template_name: 'account_creation_confirmation',
      library_template_button_inputs: [
        { type: 'URL', url: { base_url: 'https://daybreak.co/verify' } },
      ],
    });
    // The read-back of Meta's row.
    expect(call(1).method).toBe('GET');
    expect(call(1).url.startsWith(`${whatsappGraphBase()}/${META_ID}?`)).toBe(
      true,
    );
    expect(undici).not.toHaveBeenCalled();
  });

  it('claims a SUBMITTING row before Meta is called, on the acting channel', async () => {
    metaAnswers();
    const s = setup();
    s.repo.insertLibraryClaim.mockImplementation(() => {
      expect(fetchSpy).not.toHaveBeenCalled();
      return Promise.resolve({ id: CLAIM_ID });
    });

    await s.service.use(WS, USER, USE);

    expect(s.repo.insertLibraryClaim).toHaveBeenCalledWith(s.db, {
      workspaceId: WS,
      channelId: 41,
      wabaId: WABA,
      name: 'account_ready',
      language: 'en_US',
      category: 'UTILITY',
      templateType: 'DEFAULT',
      libraryTemplateName: 'account_creation_confirmation',
      userId: USER,
      submittedAt: NOW,
    });
  });

  it('stores Meta’s APPROVED answer with its components and parsed spec (storeSubmitted sets first_approved_at)', async () => {
    metaAnswers();
    const s = setup();

    await s.service.use(WS, USER, USE);

    expect(s.repo.storeSubmitted).toHaveBeenCalledTimes(1);
    const [exec, id, stored] = s.repo.storeSubmitted.mock.calls[0];
    expect(exec).toBe(s.tx);
    expect(id).toBe(CLAIM_ID);
    expect(stored).toMatchObject({
      metaTemplateId: META_ID,
      status: 'APPROVED',
      category: 'UTILITY',
      templateType: 'DEFAULT',
      parameterFormat: 'POSITIONAL',
      ttlSeconds: null,
      components: CREATED_ROW.components,
    });
    expect(stored.spec).toMatchObject({
      category: 'UTILITY',
      type: 'DEFAULT',
      body: { text: 'Hi {{1}}, your account is ready.' },
    });
  });

  it('records submitted (the person, no draft before it) then the move to APPROVED, and notifies after the commit', async () => {
    metaAnswers();
    const s = setup();

    await s.service.use(WS, USER, USE);

    expect(s.events.record).toHaveBeenCalledTimes(2);
    expect(s.events.record.mock.calls[0]).toEqual([
      s.tx,
      {
        templateId: CLAIM_ID,
        workspaceId: WS,
        type: 'submitted',
        fromStatus: null,
        toStatus: 'SUBMITTING',
        data: {
          requestedCategory: 'UTILITY',
          libraryTemplateName: 'account_creation_confirmation',
        },
        actorUserId: USER,
        createdAt: NOW,
      },
    ]);
    expect(s.events.record.mock.calls[1][1]).toMatchObject({
      templateId: CLAIM_ID,
      workspaceId: WS,
      type: 'status_changed',
      fromStatus: 'SUBMITTING',
      toStatus: 'APPROVED',
    });
    expect(s.notifier.notify).toHaveBeenCalledTimes(1);
    expect(s.reads.getLanguageDetail).toHaveBeenCalledWith(WS, CLAIM_ID, {
      canManage: true,
    });
  });

  it('a dynamic URL: {{1}} appended, the example is the whole URL; a phone input as phone_number', async () => {
    metaAnswers();
    const s = setup();

    await s.service.use(WS, USER, {
      ...USE,
      buttonInputs: [
        {
          type: 'URL',
          url: {
            baseUrl: 'https://daybreak.co/orders/',
            urlSuffixExample: '1042',
          },
        },
        { type: 'PHONE_NUMBER', phoneNumber: '+12025550134' },
      ],
    });

    expect(
      (call(0).body as Record<string, unknown>).library_template_button_inputs,
    ).toEqual([
      {
        type: 'URL',
        url: {
          base_url: 'https://daybreak.co/orders/{{1}}',
          url_suffix_example: 'https://daybreak.co/orders/1042',
        },
      },
      { type: 'PHONE_NUMBER', phone_number: '+12025550134' },
    ]);
  });

  it('no button inputs: none are sent', async () => {
    metaAnswers();
    const s = setup();
    await s.service.use(WS, USER, { ...USE, buttonInputs: undefined });
    expect(call(0).body).not.toHaveProperty('library_template_button_inputs');
  });

  it('getTemplate failing still answers 201: components [] and no spec, for the sync to fill', async () => {
    metaAnswers(undefined, () =>
      Promise.resolve(reply({ error: { message: 'Boom', code: 1 } }, 500)),
    );
    const s = setup();

    await expect(s.service.use(WS, USER, USE)).resolves.toEqual({
      httpStatus: 201,
      body: DETAIL,
    });
    expect(s.repo.storeSubmitted.mock.calls[0][2]).toMatchObject({
      metaTemplateId: META_ID,
      status: 'APPROVED',
      components: [],
      spec: null,
      templateType: 'DEFAULT',
      parameterFormat: null,
    });
  });

  it('a taken name → 409 NAME_TAKEN: no claim, no Meta call', async () => {
    const s = setup({ nameState: 'taken' });
    const r = await refusal(s.service.use(WS, USER, USE));
    expect(r.status).toBe(409);
    expect(r.body).toEqual({
      statusCode: 409,
      code: 'NAME_TAKEN',
      message: 'account_ready already exists. Add a language to it instead.',
      details: { groupKey: `${WABA}:account_ready` },
    });
    expect(s.names.check).toHaveBeenCalledWith(WS, {
      wabaId: WABA,
      name: 'account_ready',
      language: 'en_US',
    });
    expect(s.repo.insertLibraryClaim).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('the name taken by a use racing this one (the claim’s unique index) → 409 NAME_TAKEN, no Meta call', async () => {
    const s = setup();
    s.repo.insertLibraryClaim.mockResolvedValue('name_taken');
    const r = await refusal(s.service.use(WS, USER, USE));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('NAME_TAKEN');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('at Meta’s template cap → 409 TEMPLATE_LIMIT_REACHED before any claim or Meta call', async () => {
    const s = setup({ counts: { count: 250, limit: 250 } });
    const r = await refusal(s.service.use(WS, USER, USE));
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({
      code: 'TEMPLATE_LIMIT_REACHED',
      details: { count: 250, limit: 250 },
    });
    expect(s.repo.insertLibraryClaim).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('Meta refuses (100) → 422 META_REJECTED_REQUEST; the claim is removed, nothing stored or recorded', async () => {
    metaAnswers(() =>
      Promise.resolve(
        reply(
          {
            error: {
              message: 'Invalid parameter',
              code: 100,
              error_user_msg: 'The button input is missing.',
              fbtrace_id: 'AbC',
            },
          },
          400,
        ),
      ),
    );
    const s = setup();

    const r = await refusal(s.service.use(WS, USER, USE));

    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({
      code: 'META_REJECTED_REQUEST',
      message: 'Meta didn’t accept this template: The button input is missing.',
    });
    expect(s.repo.deleteLibraryClaim).toHaveBeenCalledWith(s.tx, CLAIM_ID);
    expect(s.repo.storeSubmitted).not.toHaveBeenCalled();
    expect(s.events.record).not.toHaveBeenCalled();
    expect(s.names.addLock).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('Meta 100/2388024 (name exists at Meta) → 409 NAME_TAKEN with our copy; the claim is removed', async () => {
    metaAnswers(() =>
      Promise.resolve(
        reply(
          { error: { message: 'Exists', code: 100, error_subcode: 2388024 } },
          400,
        ),
      ),
    );
    const s = setup();
    const r = await refusal(s.service.use(WS, USER, USE));
    expect(r.status).toBe(409);
    expect(r.body).toEqual({
      statusCode: 409,
      code: 'NAME_TAKEN',
      message: 'account_ready already exists. Add a language to it instead.',
      details: { groupKey: `${WABA}:account_ready` },
    });
    expect(s.repo.deleteLibraryClaim).toHaveBeenCalledWith(s.tx, CLAIM_ID);
  });

  it('no answer from Meta → 202 with the row as it stands: the claim stays SUBMITTING, submitted recorded', async () => {
    metaAnswers(() => Promise.reject(new TypeError('fetch failed')));
    const s = setup();
    s.reads.getLanguageDetail.mockResolvedValue({
      id: CLAIM_ID,
      status: 'SUBMITTING',
    });

    await expect(s.service.use(WS, USER, USE)).resolves.toEqual({
      httpStatus: 202,
      body: { id: CLAIM_ID, status: 'SUBMITTING' },
    });
    expect(s.repo.deleteLibraryClaim).not.toHaveBeenCalled();
    expect(s.repo.storeSubmitted).not.toHaveBeenCalled();
    expect(s.events.record).toHaveBeenCalledTimes(1);
    expect(s.events.record.mock.calls[0][0]).toBe(s.db);
    expect(s.events.record.mock.calls[0][1]).toMatchObject({
      type: 'submitted',
      fromStatus: null,
      toStatus: 'SUBMITTING',
    });
  });

  it('Meta unavailable (HTTP 503) → 202 too, the claim kept', async () => {
    metaAnswers(() =>
      Promise.resolve(reply({ error: { message: 'Down', code: 2 } }, 503)),
    );
    const s = setup();
    const result = await s.service.use(WS, USER, USE);
    expect(result.httpStatus).toBe(202);
    expect(s.repo.deleteLibraryClaim).not.toHaveBeenCalled();
  });

  it('AUTHENTICATION claims an OTP row', async () => {
    metaAnswers(() =>
      Promise.resolve(
        reply({ id: META_ID, status: 'APPROVED', category: 'AUTHENTICATION' }),
      ),
    );
    const s = setup();
    await s.service.use(WS, USER, {
      ...USE,
      libraryTemplateName: 'verify_code_one_tap',
      category: 'AUTHENTICATION',
      buttonInputs: [],
    });
    expect(s.repo.insertLibraryClaim.mock.calls[0][1]).toMatchObject({
      category: 'AUTHENTICATION',
      templateType: 'OTP',
    });
    expect(call(0).body).toMatchObject({ category: 'AUTHENTICATION' });
  });
});
