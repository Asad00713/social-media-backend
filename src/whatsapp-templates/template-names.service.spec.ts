import { HttpException } from '@nestjs/common';
import { getTableName } from 'drizzle-orm';
import { TemplateNamesService } from './template-names.service';
import type { WabaResolver } from './waba-resolver.service';

// No HTTP here: the db and the resolver are stubs, so there is no fetch to
// stub. Undici is guarded anyway so a stray Graph client import fails loudly.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));

const WS = 'ws-1';
const WABA = '1234';
const FUTURE = new Date('2099-01-10T00:00:00.000Z');
const FURTHER = new Date('2099-02-20T00:00:00.000Z');

type Rows = Array<Record<string, unknown>>;

/**
 * A drizzle select chain whose result is the next queued answer for the table
 * named in `.from()`. Every other method returns the same chain, and awaiting
 * it (at any point) resolves the answer.
 */
function stubDb(queues: Record<string, Rows[]>) {
  const asked: string[] = [];
  const select = jest.fn(() => {
    let table = '';
    const chain: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'orderBy', 'limit']) {
      chain[m] = (arg?: unknown) => {
        if (m === 'from') table = getTableName(arg as never);
        return chain;
      };
    }
    chain.then = (
      resolve: (v: Rows) => unknown,
      reject: (e: unknown) => unknown,
    ) => {
      asked.push(table);
      const next = queues[table]?.shift();
      return next === undefined
        ? reject(new Error(`unexpected query on ${table}`))
        : resolve(next);
    };
    return chain;
  });
  return { db: { select }, asked };
}

function build(queues: Record<string, Rows[]>, wabaIds: string[] = [WABA]) {
  const { db, asked } = stubDb(queues);
  const resolver = {
    listWabas: jest
      .fn()
      .mockResolvedValue(wabaIds.map((wabaId) => ({ wabaId, channels: [] }))),
  } as unknown as WabaResolver;
  const service = new TemplateNamesService(db as never, resolver);
  return { service, asked };
}

const q = (
  over: Partial<Parameters<TemplateNamesService['check']>[1]> = {},
) => ({
  wabaId: WABA,
  name: 'weekend_box',
  language: 'en_US',
  ...over,
});

const LOCKS = 'whatsapp_template_name_locks';
const TEMPLATES = 'whatsapp_message_templates';
const EVENTS = 'whatsapp_template_events';

describe('TemplateNamesService.check', () => {
  beforeEach(() => {
    mockUndiciCalls.n = 0;
  });

  it.each(['', 'Weekend Box', 'weekend-box', 'x'.repeat(513)])(
    '%p is invalid',
    async (name) => {
      const { service, asked } = build({});
      await expect(service.check(WS, q({ name }))).resolves.toEqual({
        name,
        state: 'invalid',
        lockedUntil: null,
        taken: null,
      });
      expect(asked).toEqual([]); // answered without touching the db
    },
  );

  it('accepts a name of exactly 512 characters', async () => {
    const name = 'a'.repeat(512);
    const { service } = build({ [LOCKS]: [[]], [TEMPLATES]: [[]] });
    await expect(service.check(WS, q({ name }))).resolves.toMatchObject({
      state: 'available',
    });
  });

  it('an unknown WABA is WABA_NOT_FOUND', async () => {
    const { service } = build({}, ['other']);
    const err = await service.check(WS, q()).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getResponse()).toMatchObject({
      code: 'WABA_NOT_FOUND',
    });
  });

  it('is available when nothing holds the name', async () => {
    const { service } = build({ [LOCKS]: [[]], [TEMPLATES]: [[]] });
    await expect(service.check(WS, q())).resolves.toEqual({
      name: 'weekend_box',
      state: 'available',
      lockedUntil: null,
      taken: null,
    });
  });

  it('taken by a Meta row in any language for a new template', async () => {
    const { service } = build({
      [LOCKS]: [[]],
      [TEMPLATES]: [[{ language: 'ar' }]],
    });
    await expect(service.check(WS, q())).resolves.toEqual({
      name: 'weekend_box',
      state: 'taken',
      lockedUntil: null,
      taken: { groupKey: '1234:weekend_box', languages: ['ar'] },
    });
  });

  it('lists every language of the group, sorted once each', async () => {
    const { service } = build({
      [LOCKS]: [[]],
      [TEMPLATES]: [
        [{ language: 'ar' }, { language: 'en_US' }, { language: 'ar' }],
      ],
    });
    const r = await service.check(WS, q());
    expect(r.taken?.languages).toEqual(['ar', 'en_US']);
  });

  it('a draft with the same name does not make it taken', async () => {
    // The query excludes DRAFT rows, so a workspace holding only drafts of the
    // name sees no rows at all.
    const { service } = build({ [LOCKS]: [[]], [TEMPLATES]: [[]] });
    await expect(service.check(WS, q())).resolves.toMatchObject({
      state: 'available',
    });
  });

  it('locked until the latest lock of any language', async () => {
    // The query orders by locked_until desc and takes one: the later of two.
    const { service } = build({
      [LOCKS]: [[{ lockedUntil: FURTHER }]],
    });
    await expect(service.check(WS, q())).resolves.toEqual({
      name: 'weekend_box',
      state: 'locked',
      lockedUntil: FURTHER.toISOString(),
      taken: null,
    });
  });

  it('locked wins over taken', async () => {
    const { service, asked } = build({
      [LOCKS]: [[{ lockedUntil: FUTURE }]],
      [TEMPLATES]: [[{ language: 'ar' }]],
    });
    const r = await service.check(WS, q());
    expect(r.state).toBe('locked');
    expect(asked).not.toContain(TEMPLATES);
  });

  it('add-language draft: only (name, language) counts', async () => {
    // en_US approved: asking for ar finds no row on (name, ar) -> available.
    const free = build({
      [TEMPLATES]: [[{ status: 'DRAFT' }], []],
      [EVENTS]: [[{ id: 'e1' }]],
      [LOCKS]: [[]],
    });
    await expect(
      free.service.check(WS, q({ language: 'ar', excludeId: 'draft-1' })),
    ).resolves.toMatchObject({ state: 'available', taken: null });

    // Asking for en_US finds the approved row -> taken.
    const used = build({
      [TEMPLATES]: [[{ status: 'DRAFT' }], [{ language: 'en_US' }]],
      [EVENTS]: [[{ id: 'e1' }]],
      [LOCKS]: [[]],
    });
    await expect(
      used.service.check(WS, q({ language: 'en_US', excludeId: 'draft-1' })),
    ).resolves.toMatchObject({
      state: 'taken',
      taken: { groupKey: '1234:weekend_box', languages: ['en_US'] },
    });
  });

  it('addLanguage: true is add-language mode without a draft to read: only (name, language) counts', async () => {
    // ar is free though en_US of the name is approved; no draft or event read.
    const free = build({ [LOCKS]: [[]], [TEMPLATES]: [[]] });
    await expect(
      free.service.check(WS, q({ language: 'ar', addLanguage: true })),
    ).resolves.toMatchObject({ state: 'available', taken: null });
    expect(free.asked).toEqual([LOCKS, TEMPLATES]);

    const used = build({
      [LOCKS]: [[]],
      [TEMPLATES]: [[{ language: 'en_US' }]],
    });
    await expect(
      used.service.check(WS, q({ language: 'en_US', addLanguage: true })),
    ).resolves.toMatchObject({
      state: 'taken',
      taken: { groupKey: '1234:weekend_box', languages: ['en_US'] },
    });
  });

  it('a new-template draft with excludeId is still checked by name', async () => {
    // The draft was created via 'new': no add_language event, so any language
    // of the name counts and the lookups carry no language scope.
    const { service, asked } = build({
      [TEMPLATES]: [[{ status: 'DRAFT' }], [{ language: 'ar' }]],
      [EVENTS]: [[]],
      [LOCKS]: [[]],
    });
    const r = await service.check(
      WS,
      q({ language: 'en_US', excludeId: 'draft-1' }),
    );
    expect(r).toMatchObject({ state: 'taken', taken: { languages: ['ar'] } });
    expect(asked).toEqual([TEMPLATES, EVENTS, LOCKS, TEMPLATES]);
  });

  it('an excludeId that is not a draft of this workspace is a new-template check', async () => {
    const { service, asked } = build({
      [TEMPLATES]: [[], []],
      [LOCKS]: [[]],
    });
    await service.check(WS, q({ excludeId: 'someone-elses' }));
    expect(asked).not.toContain(EVENTS);
  });

  it('a Meta row as excludeId is not add-language mode', async () => {
    const { service, asked } = build({
      [TEMPLATES]: [[{ status: 'APPROVED' }], []],
      [LOCKS]: [[]],
    });
    await service.check(WS, q({ excludeId: 'meta-row' }));
    expect(asked).not.toContain(EVENTS);
  });
});

describe('TemplateNamesService.isAddLanguageDraft', () => {
  it('is true when a draft_created event says via add_language', async () => {
    const { service } = build({ [EVENTS]: [[{ id: 'e1' }]] });
    await expect(service.isAddLanguageDraft('d1')).resolves.toBe(true);
  });

  it('is false with no such event', async () => {
    const { service } = build({ [EVENTS]: [[]] });
    await expect(service.isAddLanguageDraft('d1')).resolves.toBe(false);
  });
});
