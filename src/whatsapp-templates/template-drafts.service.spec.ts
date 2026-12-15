import { HttpException } from '@nestjs/common';
import { TemplateDraftsService } from './template-drafts.service';
import type { TemplateEventsService } from './template-events.service';
import type { TemplateNamesService } from './template-names.service';
import type { TemplateReadService } from './template-read.service';
import type { TemplateSpec } from './types/template-spec.types';
import type { WabaResolver } from './waba-resolver.service';
import { templateError } from './whatsapp-template-errors';

// No HTTP here: db, resolver and read service are stubs. Both fetches are
// guarded anyway so a stray Graph call fails loudly and is counted.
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

const WS = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const VIEWER = { canManage: true };

const SPEC: TemplateSpec = {
  version: 1,
  category: 'MARKETING',
  type: 'DEFAULT',
  parameterFormat: 'POSITIONAL',
  header: null,
  body: { text: 'Hello {{1}}' },
  footer: null,
  buttons: [],
  variables: [],
  carousel: null,
  catalog: null,
  callPermission: false,
  otp: null,
  ttlSeconds: null,
  categoryHintDismissedFor: null,
};

type Row = Record<string, any>;

/** The db calls the service makes, with what each was given. */
function stubDb() {
  const calls = {
    inserted: [] as Row[],
    set: [] as Row[],
    deleted: 0,
  };
  const answers = {
    update: [] as Row[][],
    delete: [] as Row[][],
  };
  const tx = {
    insert: () => ({
      values: (v: Row) => {
        calls.inserted.push(v);
        return { returning: () => Promise.resolve([{ id: ID }]) };
      },
    }),
  };
  const db = {
    transaction: jest.fn((fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    update: () => ({
      set: (s: Row) => {
        calls.set.push(s);
        return {
          where: () => ({
            returning: () => Promise.resolve(answers.update.shift() ?? []),
          }),
        };
      },
    }),
    delete: () => ({
      where: () => ({
        returning: () => {
          calls.deleted++;
          return Promise.resolve(answers.delete.shift() ?? []);
        },
      }),
    }),
  };
  return { db, tx, calls, answers };
}

function build(
  opts: {
    row?: Row | null;
    addLanguage?: boolean;
    acting?: () => Promise<unknown>;
  } = {},
) {
  const { db, tx, calls, answers } = stubDb();
  const wabas = {
    resolveActing: jest.fn(
      opts.acting ??
        (() =>
          Promise.resolve({
            channelId: 7,
            accessToken: 'tok',
            phoneNumberIds: ['p1'],
          })),
    ),
  };
  const events = { record: jest.fn().mockResolvedValue(undefined) };
  const names = {
    isAddLanguageDraft: jest.fn().mockResolvedValue(opts.addLanguage ?? false),
  };
  const row = opts.row === undefined ? draftRow() : opts.row;
  const reads = {
    findRowInWorkspace: jest.fn(() =>
      row
        ? Promise.resolve(row)
        : Promise.reject(templateError('TEMPLATE_NOT_FOUND')),
    ),
    // The detail re-read after a write: the row a create just inserted,
    // otherwise the stored row.
    getLanguageDetail: jest.fn((_ws: string, id: string) => {
      const source = calls.inserted.at(-1) ?? row;
      return Promise.resolve({
        id,
        status: source?.status ?? 'DRAFT',
        draftVersion: source?.draftVersion ?? 0,
        metaTemplateId: source?.metaTemplateId ?? null,
      });
    }),
  };
  const service = new TemplateDraftsService(
    db as never,
    wabas as unknown as WabaResolver,
    events as unknown as TemplateEventsService,
    names as unknown as TemplateNamesService,
    reads as unknown as TemplateReadService,
  );
  return { service, db, tx, calls, answers, wabas, events, names, reads };
}

function draftRow(over: Row = {}): Row {
  return {
    id: ID,
    workspaceId: WS,
    status: 'DRAFT',
    name: 'weekend_box',
    language: 'en_US',
    draftVersion: 3,
    ...over,
  };
}

const createDto = (over: Row = {}) =>
  ({
    wabaId: 'waba-1',
    title: 'Weekend box',
    name: 'weekend_box',
    language: 'en_US',
    spec: SPEC,
    ...over,
  }) as never;

async function errorOf(p: Promise<unknown>): Promise<HttpException> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(HttpException);
  return err as HttpException;
}

const bodyOf = (e: HttpException) => e.getResponse() as Row;

describe('TemplateDraftsService', () => {
  beforeEach(() => {
    mockUndiciCalls.n = 0;
    mockFetchCalls.n = 0;
  });

  afterEach(() => {
    expect(mockFetchCalls.n).toBe(0);
    expect(mockUndiciCalls.n).toBe(0);
  });

  // ---------------------------------------------------------------- create

  it('creates a DRAFT with version 0 and a draft_created event', async () => {
    const { service, calls, events, tx, reads } = build();
    const detail = await service.create(WS, USER, createDto(), VIEWER);

    expect(calls.inserted).toHaveLength(1);
    expect(calls.inserted[0]).toMatchObject({
      workspaceId: WS,
      channelId: 7,
      wabaId: 'waba-1',
      metaTemplateId: null,
      name: 'weekend_box',
      language: 'en_US',
      title: 'Weekend box',
      status: 'DRAFT',
      category: 'MARKETING',
      templateType: 'DEFAULT',
      parameterFormat: 'POSITIONAL',
      draftVersion: 0,
      createdByUserId: USER,
      lastEditedByUserId: USER,
      origin: null,
    });
    expect(calls.inserted[0].lastEditedAt).toBeInstanceOf(Date);
    expect(events.record).toHaveBeenCalledWith(tx, {
      templateId: ID,
      workspaceId: WS,
      type: 'draft_created',
      data: { via: 'new' },
      actorUserId: USER,
    });
    expect(reads.getLanguageDetail).toHaveBeenCalledWith(WS, ID, VIEWER);
    expect(detail).toMatchObject({
      status: 'DRAFT',
      draftVersion: 0,
      metaTemplateId: null,
    });
  });

  it('empty title and name are fine', async () => {
    const { service, calls } = build();
    await service.create(WS, USER, createDto({ title: '', name: '' }), VIEWER);
    expect(calls.inserted[0]).toMatchObject({ title: '', name: '' });
  });

  it('stores the rebuilt spec (unknown keys dropped), the language in Meta form and the name exactly', async () => {
    const { service, calls } = build();
    await service.create(
      WS,
      USER,
      createDto({
        name: 'Weekend_Box ',
        language: 'en-US',
        spec: { ...SPEC, junk: 1, body: { text: 'Hello {{1}}', x: 2 } },
      }),
      VIEWER,
    );
    expect(calls.inserted[0].spec).toStrictEqual(SPEC);
    expect(calls.inserted[0].language).toBe('en_US');
    expect(calls.inserted[0].name).toBe('Weekend_Box ');
  });

  it('keeps the origin chat, with a missing inbox item as null', async () => {
    const { service, calls } = build();
    await service.create(
      WS,
      USER,
      createDto({
        origin: { kind: 'inbox_reply', threadKey: 't-1', contactName: 'Amy' },
      }),
      VIEWER,
    );
    expect(calls.inserted[0].origin).toEqual({
      kind: 'inbox_reply',
      threadKey: 't-1',
      inboxItemId: null,
      contactName: 'Amy',
    });
  });

  it('a bad pair is 422 VALIDATION_FAILED path type', async () => {
    const { service, calls, wabas } = build();
    const err = await errorOf(
      service.create(
        WS,
        USER,
        createDto({ spec: { ...SPEC, category: 'UTILITY', type: 'CAROUSEL' } }),
        VIEWER,
      ),
    );
    expect(err.getStatus()).toBe(422);
    expect(bodyOf(err).code).toBe('VALIDATION_FAILED');
    expect(bodyOf(err).details.issues).toContainEqual(
      expect.objectContaining({ path: 'type', rule: 'type.pair' }),
    );
    expect(wabas.resolveActing).not.toHaveBeenCalled();
    expect(calls.inserted).toHaveLength(0);
  });

  it('a WABA with no active number is 409 NO_ACTIVE_CHANNEL', async () => {
    const { service, calls, events } = build({
      acting: () => Promise.reject(templateError('NO_ACTIVE_CHANNEL')),
    });
    const err = await errorOf(service.create(WS, USER, createDto(), VIEWER));
    expect(err.getStatus()).toBe(409);
    expect(bodyOf(err).code).toBe('NO_ACTIVE_CHANNEL');
    expect(calls.inserted).toHaveLength(0);
    expect(events.record).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------- update

  it('PATCH with the current version saves and returns version + 1', async () => {
    const { service, calls, answers, events } = build();
    const at = new Date('2026-12-15T10:00:00.000Z');
    answers.update.push([{ draftVersion: 4, lastEditedAt: at }]);

    await expect(
      service.update(WS, USER, ID, { draftVersion: 3, title: 'Box' }),
    ).resolves.toEqual({
      draftVersion: 4,
      lastEditedAt: '2026-12-15T10:00:00.000Z',
    });
    expect(calls.set[0]).toMatchObject({
      title: 'Box',
      lastEditedByUserId: USER,
    });
    expect(calls.set[0].lastEditedAt).toBeInstanceOf(Date);
    expect(calls.set[0].updatedAt).toBeInstanceOf(Date);
    // The bump is SQL (draft_version + 1), not a value read earlier.
    expect(typeof calls.set[0].draftVersion).toBe('object');
    // Untouched fields are not written.
    expect(calls.set[0]).not.toHaveProperty('name');
    expect(calls.set[0]).not.toHaveProperty('spec');
    expect(events.record).not.toHaveBeenCalled();
  });

  it('PATCH with a stale version is 409 DRAFT_CHANGED carrying the current row', async () => {
    const { service, reads } = build({ row: draftRow({ draftVersion: 4 }) });
    const err = await errorOf(
      service.update(WS, USER, ID, { draftVersion: 3, title: 'Box' }),
    );
    expect(err.getStatus()).toBe(409);
    expect(bodyOf(err).code).toBe('DRAFT_CHANGED');
    expect(bodyOf(err).details.current.draftVersion).toBe(4);
    expect(reads.getLanguageDetail).toHaveBeenCalledWith(WS, ID, {
      canManage: true,
    });
  });

  it('PATCH on a PENDING row is 409 NOT_A_DRAFT', async () => {
    const { service } = build({ row: draftRow({ status: 'PENDING' }) });
    const err = await errorOf(
      service.update(WS, USER, ID, { draftVersion: 3, title: 'Box' }),
    );
    expect(err.getStatus()).toBe(409);
    expect(bodyOf(err).code).toBe('NOT_A_DRAFT');
  });

  it('PATCH on a missing or foreign row is 404 TEMPLATE_NOT_FOUND', async () => {
    const { service } = build({ row: null });
    const err = await errorOf(
      service.update(WS, USER, ID, { draftVersion: 3, title: 'Box' }),
    );
    expect(err.getStatus()).toBe(404);
    expect(bodyOf(err).code).toBe('TEMPLATE_NOT_FOUND');
  });

  it('PATCH changing the name of an add-language draft is 422 name.locked', async () => {
    const { service, calls } = build({ addLanguage: true });
    const err = await errorOf(
      service.update(WS, USER, ID, {
        draftVersion: 3,
        name: 'other_box',
        language: 'fr',
      }),
    );
    expect(err.getStatus()).toBe(422);
    expect(bodyOf(err).details.issues).toEqual([
      {
        path: 'name',
        rule: 'name.locked',
        message: 'Name and language can’t be changed after submitting.',
      },
      {
        path: 'language',
        rule: 'name.locked',
        message: 'Name and language can’t be changed after submitting.',
      },
    ]);
    expect(calls.set).toHaveLength(0);
  });

  it('an add-language draft may resend its own name and language', async () => {
    const { service, answers } = build({ addLanguage: true });
    answers.update.push([{ draftVersion: 4, lastEditedAt: new Date() }]);
    await expect(
      service.update(WS, USER, ID, {
        draftVersion: 3,
        name: 'weekend_box',
        language: 'en-US',
      }),
    ).resolves.toMatchObject({ draftVersion: 4 });
  });

  it('a new-template draft may change its name and language freely', async () => {
    const { service, calls, answers } = build({ addLanguage: false });
    answers.update.push([{ draftVersion: 4, lastEditedAt: new Date() }]);
    await service.update(WS, USER, ID, {
      draftVersion: 3,
      name: 'other_box',
      language: 'pt-BR',
    });
    expect(calls.set[0]).toMatchObject({
      name: 'other_box',
      language: 'pt_BR',
    });
  });

  it('PATCH with a new spec category updates the category column', async () => {
    const { service, calls, answers } = build();
    answers.update.push([{ draftVersion: 4, lastEditedAt: new Date() }]);
    const spec = { ...SPEC, category: 'UTILITY', junk: true };
    await service.update(WS, USER, ID, { draftVersion: 3, spec });
    expect(calls.set[0]).toMatchObject({
      category: 'UTILITY',
      templateType: 'DEFAULT',
      parameterFormat: 'POSITIONAL',
    });
    expect(calls.set[0].spec).toStrictEqual({ ...SPEC, category: 'UTILITY' });
  });

  it('PATCH with a malformed spec is 422 and writes nothing', async () => {
    const { service, calls } = build();
    const err = await errorOf(
      service.update(WS, USER, ID, {
        draftVersion: 3,
        spec: { ...SPEC, buttons: [{ type: 'GAME' }] },
      }),
    );
    expect(err.getStatus()).toBe(422);
    expect(calls.set).toHaveLength(0);
  });

  // ---------------------------------------------------------------- delete

  it('deleteDraft deletes the draft in one statement', async () => {
    const { service, answers, reads } = build();
    answers.delete.push([{ id: ID }]);
    await service.deleteDraft(WS, ID);
    expect(reads.findRowInWorkspace).not.toHaveBeenCalled();
  });

  it('deleteDraft of a row that stopped being a draft is 409 NOT_A_DRAFT', async () => {
    const { service } = build({ row: draftRow({ status: 'SUBMITTING' }) });
    const err = await errorOf(service.deleteDraft(WS, ID));
    expect(bodyOf(err).code).toBe('NOT_A_DRAFT');
  });

  it('deleteDraft of a missing row is 404 TEMPLATE_NOT_FOUND', async () => {
    const { service } = build({ row: null });
    const err = await errorOf(service.deleteDraft(WS, ID));
    expect(bodyOf(err).code).toBe('TEMPLATE_NOT_FOUND');
  });
});
