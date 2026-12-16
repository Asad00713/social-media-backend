import type { HttpException } from '@nestjs/common';

// Add language and Duplicate never call Meta. The real Graph client is wired
// in anyway, over a stubbed global fetch, and undici is stubbed too: both are
// asserted unused.
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: jest.fn(() =>
    Promise.reject(new Error('undici fetch is stubbed in this spec')),
  ),
}));

import { fetch as undiciFetch } from 'undici';
import { workspace } from '../../drizzle/schema/workspace.schema';
import { IMAGE_SAMPLE, specWith } from '../lib/__fixtures__/rules.fixtures';
import { TemplateGraphClient } from '../meta/template-graph.client';
import { emptySpecFor } from '../spec/whatsapp-template-spec';
import type { TemplateSpec, VariableSpec } from '../types/template-spec.types';
import { templateError } from '../whatsapp-template-errors';
import {
  copyName,
  copyTitle,
  TemplateGroupOpsService,
} from './template-group-ops.service';

const WS = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const NEW_ID = '88888888-8888-4888-8888-888888888888';
const WABA = '1234';
const NOW = new Date('2026-12-15T10:00:00.000Z');

const undici = undiciFetch as unknown as jest.Mock;
let fetchSpy: jest.SpyInstance;

const FIRST_NAME: VariableSpec = {
  component: 'BODY',
  key: '1',
  sample: 'Asad',
  fillFrom: { kind: 'contact.first_name' },
};

/** An image header asked when sending, a body variable filled from the contact. */
const SOURCE: TemplateSpec = specWith({
  header: { format: 'IMAGE', sample: IMAGE_SAMPLE, whenSending: 'ask' },
  body: {
    text: 'Hi {{1}}, fresh beans every Saturday. Reply STOP to opt out.',
  },
  variables: [FIRST_NAME],
});

function rowOf(over: Record<string, unknown> = {}) {
  return {
    id: ID,
    workspaceId: WS,
    channelId: 7,
    wabaId: WABA,
    metaTemplateId: '1',
    name: 'weekend_box',
    language: 'en_US',
    title: 'Weekend box',
    category: 'MARKETING',
    templateType: 'DEFAULT',
    parameterFormat: 'POSITIONAL',
    status: 'APPROVED',
    spec: SOURCE as TemplateSpec | null,
    origin: {
      kind: 'inbox_reply',
      threadKey: 't-1',
      inboxItemId: null,
      contactName: 'Asad',
    },
    libraryTemplateName: 'order_confirmation',
    firstApprovedAt: new Date('2026-11-01T00:00:00.000Z'),
    ...over,
  };
}

const DETAIL = { id: NEW_ID, status: 'DRAFT', draftVersion: 0 };

function setup(
  o: {
    row?: ReturnType<typeof rowOf> | null;
    group?: ReturnType<typeof rowOf>[];
    /** Names `check` answers `taken` for (any language). */
    takenNames?: string[];
    /** Names a draft of this workspace and WABA already has. */
    draftNames?: string[];
  } = {},
) {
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
          Promise.resolve(table === workspace ? [{ timezone: 'UTC' }] : []),
      };
      return chain;
    }),
  };
  const repo = {
    findGroupRows: jest.fn().mockResolvedValue(o.group ?? [rowOf()]),
    insertDraft: jest.fn().mockResolvedValue(NEW_ID),
    draftNameExists: jest.fn(
      (_dbx: unknown, _ws: string, _waba: string, name: string) =>
        Promise.resolve((o.draftNames ?? []).includes(name)),
    ),
  };
  const row = o.row === undefined ? rowOf() : o.row;
  const reads = {
    findRowInWorkspace: jest.fn(() =>
      row
        ? Promise.resolve(row)
        : Promise.reject(templateError('TEMPLATE_NOT_FOUND')),
    ),
    getLanguageDetail: jest.fn().mockResolvedValue(DETAIL),
  };
  const names = {
    check: jest.fn((_ws: string, q: { name: string }) =>
      Promise.resolve({
        name: q.name,
        state: (o.takenNames ?? []).includes(q.name) ? 'taken' : 'available',
        lockedUntil: null,
        taken: (o.takenNames ?? []).includes(q.name)
          ? { groupKey: `${WABA}:${q.name}`, languages: ['en_US'] }
          : null,
      }),
    ),
    addLock: jest.fn(),
  };
  const wabas = {
    resolveActing: jest.fn().mockResolvedValue({
      channelId: 41,
      accessToken: 'EAAG-channel-token',
      phoneNumberIds: ['p1'],
    }),
  };
  const events = { record: jest.fn().mockResolvedValue(undefined) };
  const service = new TemplateGroupOpsService(
    db as never,
    repo as never,
    reads as never,
    { deleteDraft: jest.fn() } as never,
    names as never,
    wabas as never,
    new TemplateGraphClient(),
    events as never,
  );
  const inserted = () =>
    repo.insertDraft.mock.calls[0][1] as Record<string, any>;
  return {
    db,
    tx,
    repo,
    reads,
    names,
    wabas,
    events,
    service,
    inserted,
  };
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

beforeEach(() => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
  });
  fetchSpy = jest
    .spyOn(global, 'fetch')
    .mockRejectedValue(new Error('fetch is stubbed in this spec'));
  undici.mockClear();
});

afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(undici).not.toHaveBeenCalled();
  jest.useRealTimers();
  fetchSpy.mockRestore();
  jest.restoreAllMocks();
});

describe('TemplateGroupOpsService.addLanguage', () => {
  it('adds ar to an en_US group: a DRAFT with the group’s name, title, category and type, the spec copied, draft_created { via: add_language }', async () => {
    const s = setup();

    await expect(
      s.service.addLanguage(WS, USER, ID, {
        language: 'ar',
        startFrom: 'copy',
      }),
    ).resolves.toBe(DETAIL);

    expect(s.names.check).toHaveBeenCalledWith(WS, {
      wabaId: WABA,
      name: 'weekend_box',
      language: 'ar',
      addLanguage: true,
    });
    expect(s.repo.insertDraft).toHaveBeenCalledWith(s.tx, {
      workspaceId: WS,
      channelId: 41,
      wabaId: WABA,
      metaTemplateId: null,
      name: 'weekend_box',
      language: 'ar',
      title: 'Weekend box',
      status: 'DRAFT',
      spec: SOURCE,
      category: 'MARKETING',
      templateType: 'DEFAULT',
      parameterFormat: 'POSITIONAL',
      draftVersion: 0,
      createdByUserId: USER,
      lastEditedByUserId: USER,
      lastEditedAt: NOW,
      origin: null,
      libraryTemplateName: null,
    });
    expect(s.events.record).toHaveBeenCalledWith(s.tx, {
      templateId: NEW_ID,
      workspaceId: WS,
      type: 'draft_created',
      data: { via: 'add_language' },
      actorUserId: USER,
    });
    expect(s.reads.getLanguageDetail).toHaveBeenCalledWith(WS, NEW_ID, {
      canManage: true,
    });
  });

  it('startFrom empty: the type’s empty spec (body ""), the header’s format, sample and when-sending kept, variables kept with empty samples and the same fillFrom', async () => {
    const s = setup();

    await s.service.addLanguage(WS, USER, ID, {
      language: 'ar',
      startFrom: 'empty',
    });

    const spec = s.inserted().spec as TemplateSpec;
    expect(spec).toEqual({
      ...emptySpecFor('MARKETING', 'DEFAULT'),
      header: { format: 'IMAGE', sample: IMAGE_SAMPLE, whenSending: 'ask' },
      variables: [{ ...FIRST_NAME, sample: '' }],
    });
    expect(spec.body.text).toBe('');
    expect(spec.variables[0].fillFrom).toEqual({ kind: 'contact.first_name' });
  });

  it('startFrom empty with a TEXT header keeps the TEXT format and empties its text', async () => {
    const s = setup({
      row: rowOf({
        spec: specWith({ header: { format: 'TEXT', text: 'Weekend box' } }),
      }),
    });
    await s.service.addLanguage(WS, USER, ID, {
      language: 'ar',
      startFrom: 'empty',
    });
    expect((s.inserted().spec as TemplateSpec).header).toEqual({
      format: 'TEXT',
      text: '',
    });
  });

  it('a language arriving as pt-BR is stored as pt_BR; the name exactly as the group has it', async () => {
    const s = setup();
    await s.service.addLanguage(WS, USER, ID, {
      language: 'pt-BR',
      startFrom: 'copy',
    });
    expect(s.inserted()).toMatchObject({
      language: 'pt_BR',
      name: 'weekend_box',
    });
  });

  it('adding en_US again (already in the group) → 409 NAME_TAKEN { groupKey }; nothing created', async () => {
    const s = setup();
    const r = await refusal(
      s.service.addLanguage(WS, USER, ID, {
        language: 'en_US',
        startFrom: 'copy',
      }),
    );
    expect(r.status).toBe(409);
    expect(r.body).toEqual({
      statusCode: 409,
      code: 'NAME_TAKEN',
      message: 'weekend_box already exists. Add a language to it instead.',
      details: { groupKey: '1234:weekend_box' },
    });
    expect(s.repo.insertDraft).not.toHaveBeenCalled();
  });

  it('a draft of the group already in that language also makes it NAME_TAKEN', async () => {
    const s = setup({
      group: [
        rowOf(),
        rowOf({
          id: NEW_ID,
          language: 'ar',
          status: 'DRAFT',
          metaTemplateId: null,
        }),
      ],
    });
    const r = await refusal(
      s.service.addLanguage(WS, USER, ID, {
        language: 'ar',
        startFrom: 'copy',
      }),
    );
    expect(r.body.code).toBe('NAME_TAKEN');
    expect(s.repo.insertDraft).not.toHaveBeenCalled();
  });

  it('(name, language) locked at Meta → 409 NAME_LOCKED with the date and lockedUntil', async () => {
    const s = setup();
    s.names.check.mockResolvedValue({
      name: 'weekend_box',
      state: 'locked',
      lockedUntil: '2027-01-10T12:00:00.000Z',
      taken: null,
    } as never);
    const r = await refusal(
      s.service.addLanguage(WS, USER, ID, {
        language: 'ar',
        startFrom: 'copy',
      }),
    );
    expect(r.status).toBe(409);
    expect(r.body).toEqual({
      statusCode: 409,
      code: 'NAME_LOCKED',
      message:
        'weekend_box was deleted recently. Meta keeps the name locked until Jan 10.',
      details: { lockedUntil: '2027-01-10T12:00:00.000Z' },
    });
    expect(s.repo.insertDraft).not.toHaveBeenCalled();
  });

  it('(name, language) taken by a row the group read missed → 409 NAME_TAKEN', async () => {
    const s = setup({ takenNames: ['weekend_box'] });
    const r = await refusal(
      s.service.addLanguage(WS, USER, ID, {
        language: 'ar',
        startFrom: 'copy',
      }),
    );
    expect(r.body).toMatchObject({
      code: 'NAME_TAKEN',
      details: { groupKey: '1234:weekend_box' },
    });
  });

  it('a source with no name yet → 422 VALIDATION_FAILED name.pattern', async () => {
    const s = setup({ row: rowOf({ name: '', status: 'DRAFT' }) });
    const r = await refusal(
      s.service.addLanguage(WS, USER, ID, {
        language: 'ar',
        startFrom: 'copy',
      }),
    );
    expect(r.status).toBe(422);
    expect(r.body.details.issues).toEqual([
      {
        path: 'name',
        rule: 'name.pattern',
        message: 'Use lowercase letters, numbers and _ only.',
      },
    ]);
    expect(s.names.check).not.toHaveBeenCalled();
  });

  it('a source with no spec (OTHER) → 409 NOT_EDITABLE', async () => {
    const s = setup({ row: rowOf({ spec: null, templateType: 'OTHER' }) });
    const r = await refusal(
      s.service.addLanguage(WS, USER, ID, {
        language: 'ar',
        startFrom: 'empty',
      }),
    );
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('NOT_EDITABLE');
    expect(s.repo.insertDraft).not.toHaveBeenCalled();
  });

  it('a source whose category and type are not an allowed pair → 422 type.pair; no empty spec, nothing created', async () => {
    const s = setup({
      row: rowOf({ spec: { ...SOURCE, type: 'OTP' }, templateType: 'OTP' }),
    });
    const r = await refusal(
      s.service.addLanguage(WS, USER, ID, {
        language: 'ar',
        startFrom: 'empty',
      }),
    );
    expect(r.status).toBe(422);
    expect(
      r.body.details.issues.map((i: { rule: string }) => i.rule),
    ).toContain('type.pair');
    expect(s.repo.insertDraft).not.toHaveBeenCalled();
  });

  it('no active number for the WABA → 409 NO_ACTIVE_CHANNEL; nothing created', async () => {
    const s = setup();
    s.wabas.resolveActing.mockRejectedValue(
      templateError('NO_ACTIVE_CHANNEL', { details: { wabaId: WABA } }),
    );
    const r = await refusal(
      s.service.addLanguage(WS, USER, ID, {
        language: 'ar',
        startFrom: 'copy',
      }),
    );
    expect(r.body.code).toBe('NO_ACTIVE_CHANNEL');
    expect(s.db.transaction).not.toHaveBeenCalled();
  });

  it('a row of another workspace → 404 TEMPLATE_NOT_FOUND', async () => {
    const s = setup({ row: null });
    const r = await refusal(
      s.service.addLanguage(WS, USER, ID, {
        language: 'ar',
        startFrom: 'copy',
      }),
    );
    expect(r.status).toBe(404);
    expect(s.repo.findGroupRows).not.toHaveBeenCalled();
  });
});

describe('TemplateGroupOpsService.duplicate', () => {
  it('a DRAFT in the same language, named weekend_box_copy, titled “Weekend box copy”, the spec copied; draft_created { via: duplicate }; origin and library name not copied', async () => {
    const s = setup();

    await expect(s.service.duplicate(WS, USER, ID)).resolves.toBe(DETAIL);

    expect(s.inserted()).toMatchObject({
      name: 'weekend_box_copy',
      title: 'Weekend box copy',
      language: 'en_US',
      status: 'DRAFT',
      spec: SOURCE,
      channelId: 41,
      draftVersion: 0,
      createdByUserId: USER,
      lastEditedAt: NOW,
      metaTemplateId: null,
      origin: null,
      libraryTemplateName: null,
    });
    // New-template mode: the name alone.
    expect(s.names.check).toHaveBeenCalledWith(WS, {
      wabaId: WABA,
      name: 'weekend_box_copy',
      language: 'en_US',
    });
    expect(s.events.record).toHaveBeenCalledWith(s.tx, {
      templateId: NEW_ID,
      workspaceId: WS,
      type: 'draft_created',
      data: { via: 'duplicate' },
      actorUserId: USER,
    });
  });

  it('weekend_box_copy taken → weekend_box_copy_2; title “Weekend box copy”', async () => {
    const s = setup({ takenNames: ['weekend_box_copy'] });
    await s.service.duplicate(WS, USER, ID);
    expect(s.inserted()).toMatchObject({
      name: 'weekend_box_copy_2',
      title: 'Weekend box copy',
    });
  });

  it('a name another draft of this workspace and WABA holds is skipped too', async () => {
    const s = setup({
      takenNames: ['weekend_box_copy'],
      draftNames: ['weekend_box_copy_2'],
    });
    await s.service.duplicate(WS, USER, ID);
    expect(s.inserted().name).toBe('weekend_box_copy_3');
  });

  it('a locked copy name is skipped', async () => {
    const s = setup();
    s.names.check.mockImplementation((_ws: string, q: { name: string }) =>
      Promise.resolve({
        name: q.name,
        state: q.name === 'weekend_box_copy' ? 'locked' : 'available',
        lockedUntil: null,
        taken: null,
      } as never),
    );
    await s.service.duplicate(WS, USER, ID);
    expect(s.inserted().name).toBe('weekend_box_copy_2');
  });

  it('an untitled row is titled by its name: “weekend_box copy”', async () => {
    const s = setup({ row: rowOf({ title: null }) });
    await s.service.duplicate(WS, USER, ID);
    expect(s.inserted().title).toBe('weekend_box copy');
  });

  it('a 510-character name gives a 512-character copy name (the base cut)', async () => {
    const long = 'a'.repeat(510);
    const s = setup({ row: rowOf({ name: long }) });
    await s.service.duplicate(WS, USER, ID);
    const name = s.inserted().name as string;
    expect(name).toHaveLength(512);
    expect(name.endsWith('_copy')).toBe(true);
  });

  it('a draft with no name yet stays unnamed; no name check', async () => {
    const s = setup({
      row: rowOf({
        name: '',
        title: 'Promo',
        status: 'DRAFT',
        metaTemplateId: null,
      }),
    });
    await s.service.duplicate(WS, USER, ID);
    expect(s.inserted()).toMatchObject({ name: '', title: 'Promo copy' });
    expect(s.names.check).not.toHaveBeenCalled();
  });

  it('a source with no spec → 409 NOT_EDITABLE; nothing created', async () => {
    const s = setup({ row: rowOf({ spec: null, templateType: 'OTHER' }) });
    const r = await refusal(s.service.duplicate(WS, USER, ID));
    expect(r.body.code).toBe('NOT_EDITABLE');
    expect(s.repo.insertDraft).not.toHaveBeenCalled();
  });
});

describe('copyName / copyTitle', () => {
  it('suffixes _copy, then _copy_n, cutting the base to fit 512', () => {
    expect(copyName('weekend_box', 1)).toBe('weekend_box_copy');
    expect(copyName('weekend_box', 3)).toBe('weekend_box_copy_3');
    expect(copyName('a'.repeat(512), 2)).toHaveLength(512);
    expect(copyName('a'.repeat(512), 2).endsWith('_copy_2')).toBe(true);
  });

  it('“{title or name} copy”, within 512 characters', () => {
    expect(copyTitle('Weekend box', 'weekend_box')).toBe('Weekend box copy');
    expect(copyTitle(null, 'weekend_box')).toBe('weekend_box copy');
    expect(copyTitle('', 'weekend_box')).toBe('weekend_box copy');
    expect(copyTitle('t'.repeat(512), 'x')).toHaveLength(512);
  });
});
