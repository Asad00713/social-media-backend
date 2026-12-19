import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { WhatsAppMessageTemplate } from '../../drizzle/schema/whatsapp-templates.schema';
import type { TemplateSpec } from '../types/template-spec.types';
import type { PresentCtx } from '../lib/template-presenter';
import { TemplatePickerService } from './template-picker.service';

// No HTTP: the db and the read service are stubs. Both fetches are guarded
// anyway so a stray Graph call fails loudly and is counted.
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
afterEach(() => {
  expect(mockUndiciCalls.n).toBe(0);
  expect(mockFetchCalls.n).toBe(0);
});

const WS = '11111111-1111-4111-8111-111111111111';
const WABA = 'waba-1';
const THREAD = '41:1010:15550188';
const NOW = new Date('2026-12-15T12:00:00Z');
const ZONE = 'America/New_York';

const CTX: PresentCtx = {
  viewer: { canManage: false },
  users: new Map(),
  places: new Map(),
  timeZone: ZONE,
  now: NOW,
};

function specOf(
  variables: TemplateSpec['variables'],
  over: Partial<TemplateSpec> = {},
): TemplateSpec {
  return {
    version: 1,
    category: 'UTILITY',
    type: 'DEFAULT',
    parameterFormat: 'POSITIONAL',
    header: null,
    body: { text: 'Hello' },
    footer: null,
    buttons: [],
    variables,
    carousel: null,
    catalog: null,
    callPermission: false,
    otp: null,
    ttlSeconds: null,
    categoryHintDismissedFor: null,
    ...over,
  };
}

const variable = (
  key: string,
  fillFrom: TemplateSpec['variables'][number]['fillFrom'],
): TemplateSpec['variables'][number] => ({
  component: 'BODY',
  key,
  sample: 'x',
  fillFrom,
});

let counter = 0;
function row(
  name: string,
  over: Partial<WhatsAppMessageTemplate> = {},
): WhatsAppMessageTemplate {
  counter += 1;
  return {
    id: `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`,
    workspaceId: WS,
    wabaId: WABA,
    metaTemplateId: `meta-${counter}`,
    name,
    language: 'en_US',
    category: 'UTILITY',
    status: 'APPROVED',
    parameterFormat: 'POSITIONAL',
    templateType: 'DEFAULT',
    spec: specOf([]),
    components: [{ type: 'BODY', text: 'Hello' }],
    qualityScore: null,
    requestedCategory: null,
    rejectionInfo: null,
    rejectionReason: null,
    pausedUntil: null,
    pauseReason: null,
    disabledAt: null,
    submittedAt: null,
    lastEditedAt: null,
    lastEditedByUserId: null,
    lastSentAt: null,
    lastSentByUserId: null,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    ...over,
  } as unknown as WhatsAppMessageTemplate;
}

const ORDER = row('order_confirmation', {
  spec: specOf([
    variable('1', { kind: 'contact.first_name' }),
    variable('2', { kind: 'ask' }),
  ]),
});
const PICKUP = row('pickup_reminder');
const LOYALTY = row('loyalty_update', {
  category: 'MARKETING',
  spec: specOf([variable('1', { kind: 'contact.first_name' })], {
    category: 'MARKETING',
  }),
});
const CALL = row('table_call', {
  templateType: 'CALL_PERMISSION',
  spec: specOf([], { type: 'CALL_PERMISSION', callPermission: true }),
});
const WEEKEND = row('weekend_box', {
  status: 'PENDING',
  submittedAt: new Date('2026-12-15T09:00:00Z'),
});
const MENU = row('new_menu', {
  status: 'PAUSED',
  pauseReason: 'FIRST_PAUSE',
  pausedUntil: new Date('2026-12-15T21:20:00Z'),
});
const AUTH = row('login_code', {
  category: 'AUTHENTICATION',
  templateType: 'OTP',
});
const DRAFT_A = row('draft_a', { status: 'DRAFT', metaTemplateId: null });
const DRAFT_B = row('draft_b', { status: 'DRAFT', metaTemplateId: null });
const REJECTED = row('rejected_one', { status: 'REJECTED' });
const FIXTURE = [
  ORDER,
  PICKUP,
  LOYALTY,
  CALL,
  WEEKEND,
  MENU,
  AUTH,
  DRAFT_A,
  DRAFT_B,
  REJECTED,
];

const WHATSAPP_CHANNEL = {
  platform: 'whatsapp',
  metadata: { wabaId: WABA, phoneNumberId: '1010' },
};

interface Seed {
  channel?: unknown;
  inbound?: unknown;
  /** The Business app contact, read only when there is no inbound row. */
  contact?: unknown;
  sent?: unknown[];
  templates?: WhatsAppMessageTemplate[];
}

/** A db whose `select()` calls answer, in order: channel, inbound, (the
 *  contact, with no inbound row), sends, templates. */
function build(seed: Seed = {}) {
  const answers: unknown[][] = [
    seed.channel === null ? [] : [seed.channel ?? WHATSAPP_CHANNEL],
    seed.inbound === undefined
      ? [{ displayName: 'Amy Flores', handle: 'amy' }]
      : seed.inbound === null
        ? []
        : [seed.inbound],
    ...(seed.inbound === null ? [seed.contact ? [seed.contact] : []] : []),
    seed.sent ?? [
      {
        templateId: ORDER.id,
        language: 'en_US',
        at: new Date('2026-12-02T15:00:00Z'),
      },
    ],
    seed.templates ?? FIXTURE,
  ];
  const where = jest.fn();
  let call = 0;
  const select = jest.fn(() => {
    const result = answers[call++] ?? [];
    const chain: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'orderBy', 'limit']) {
      chain[m] = (...args: unknown[]) => {
        if (m === 'where') where(...args);
        return chain;
      };
    }
    chain.then = (
      resolve: (v: unknown) => void,
      reject: (e: unknown) => void,
    ) => Promise.resolve(result).then(resolve, reject);
    return chain;
  });
  const reads = { presentCtx: jest.fn().mockResolvedValue(CTX) };
  const service = new TemplatePickerService(
    { select } as never,
    reads as never,
  );
  return { service, reads, select, where };
}

const names = (items: { name: string }[]) => items.map((i) => i.name);
const lines = (items: { line: string }[]) => items.map((i) => i.line);

describe('TemplatePickerService', () => {
  it('groups the WABA’s templates in the PICK order with the exact lines', async () => {
    const { service } = build();
    const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);

    expect(names(out.groups.usedWithContact)).toEqual(['order_confirmation']);
    expect(lines(out.groups.usedWithContact)).toEqual([
      'Utility · 2 variables · last sent to Amy Dec 2',
    ]);

    expect(names(out.groups.ready)).toEqual([
      'loyalty_update',
      'pickup_reminder',
      'table_call',
    ]);
    expect(lines(out.groups.ready)).toEqual([
      'Marketing · 1 variable',
      'Utility · no variables',
      'Utility · asks to call',
    ]);

    expect(names(out.groups.waiting)).toEqual(['weekend_box']);
    expect(lines(out.groups.waiting)).toEqual([
      'Submitted 3 h ago · usually within 24 h',
    ]);

    expect(names(out.groups.cantSend)).toEqual(['new_menu']);
    expect(lines(out.groups.cantSend)).toEqual([
      'Paused until 4:20 PM · quality low',
    ]);
  });

  it('leaves out Authentication, drafts, rejected rows and another WABA, and counts the library', async () => {
    // The query is scoped to workspace + WABA; another WABA's row never comes
    // back from it. A row that did slip through is not shown either way.
    const { service, where } = build();
    const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
    const shown = names([
      ...out.groups.usedWithContact,
      ...out.groups.ready,
      ...out.groups.waiting,
      ...out.groups.cantSend,
    ]);
    expect(shown).not.toContain('login_code');
    expect(shown).not.toContain('draft_a');
    expect(shown).not.toContain('rejected_one');
    expect(out.libraryCounts).toEqual({ drafts: 2, rejected: 1 });
    // The template query is the 4th select: workspace and WABA, never a channel.
    // (A drizzle clause is circular: render it with the dialect, don't stringify.)
    const query = new PgDialect().sqlToQuery(where.mock.calls[3][0]);
    expect(query.sql).toContain('"workspace_id"');
    expect(query.sql).toContain('"waba_id"');
    expect(query.sql).not.toContain('"channel_id"');
    expect(query.params).toEqual([WS, WABA]);
  });

  it('does not repeat a used template under ready', async () => {
    const { service } = build();
    const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
    expect(names(out.groups.ready)).not.toContain('order_confirmation');
  });

  it('a used template of another WABA’s id is ignored, a used one that is gone is not invented', async () => {
    const { service } = build({
      sent: [
        {
          templateId: '99999999-9999-4999-8999-999999999999',
          language: 'en_US',
          at: new Date('2026-12-03T15:00:00Z'),
        },
      ],
    });
    const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
    expect(out.groups.usedWithContact).toEqual([]);
    expect(names(out.groups.ready)).toContain('order_confirmation');
  });

  it('orders used newest send first and waiting newest submission first', async () => {
    const { service } = build({
      sent: [
        {
          templateId: PICKUP.id,
          language: 'en_US',
          at: new Date('2026-12-10T10:00:00Z'),
        },
        {
          templateId: ORDER.id,
          language: 'en_US',
          at: new Date('2026-12-02T15:00:00Z'),
        },
      ],
      templates: [
        ...FIXTURE,
        row('older_wait', {
          status: 'PENDING',
          submittedAt: new Date('2026-12-14T09:00:00Z'),
        }),
      ],
    });
    const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
    expect(names(out.groups.usedWithContact)).toEqual([
      'pickup_reminder',
      'order_confirmation',
    ]);
    expect(names(out.groups.waiting)).toEqual(['weekend_box', 'older_wait']);
    expect(out.groups.waiting[1].line).toBe(
      'Submitted Dec 14 · usually within 24 h',
    );
  });

  it('puts every language of a name in its own item', async () => {
    const { service } = build({
      templates: [PICKUP, row('pickup_reminder', { language: 'es' })],
    });
    const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
    expect(out.groups.ready.map((i) => i.language)).toEqual(['en_US', 'es']);
  });

  describe('the contact', () => {
    it('takes the first name of the latest inbound display name, and the phone from the conversation', async () => {
      const { service } = build();
      const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
      expect(out.contact).toEqual({
        firstName: 'Amy',
        phone: '+15550188',
        lastTemplateLanguage: 'en_US',
      });
    });

    it('falls back to the handle when there is no display name', async () => {
      const { service } = build({
        inbound: { displayName: '  ', handle: '15550188' },
      });
      const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
      expect(out.contact.firstName).toBe('15550188');
    });

    it('falls back to "This contact" when the thread has no inbound message', async () => {
      const { service } = build({ inbound: null });
      const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
      expect(out.contact.firstName).toBe('This contact');
    });

    it('a new chat takes the first word of the Business app contact’s full name', async () => {
      const { service, where } = build({
        inbound: null,
        sent: [],
        contact: { fullName: 'Pablo Morales' },
      });
      const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
      expect(out.contact.firstName).toBe('Pablo');
      // The contact read is the 3rd select: this channel's live contact by key.
      const query = new PgDialect().sqlToQuery(
        (where.mock.calls[2] as [SQL])[0],
      );
      expect(query.sql).toContain('"whatsapp_contacts"."contact_key"');
      expect(query.sql).toContain('"removed_at" is null');
      expect(query.params).toEqual([41, '15550188']);
    });

    it('a new chat whose number is no contact is "This contact"', async () => {
      const { service } = build({ inbound: null, sent: [] });
      const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
      expect(out.contact.firstName).toBe('This contact');
    });

    it('an inbound row wins over the contact name, which is then never read', async () => {
      const { service, select } = build({
        inbound: { displayName: 'Amy Flores', handle: 'amy' },
      });
      const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
      expect(out.contact.firstName).toBe('Amy');
      expect(select).toHaveBeenCalledTimes(4);
    });

    it('lastTemplateLanguage is the newest send’s, in Meta’s form, and null with no send', async () => {
      const newest = build({
        sent: [
          {
            templateId: ORDER.id,
            language: 'pt-BR',
            at: new Date('2026-12-05T00:00:00Z'),
          },
          {
            templateId: PICKUP.id,
            language: 'en_US',
            at: new Date('2026-12-01T00:00:00Z'),
          },
        ],
      });
      expect(
        (await newest.service.forThread(WS, THREAD, 'MEMBER', NOW)).contact
          .lastTemplateLanguage,
      ).toBe('pt_BR');

      const none = build({ sent: [] });
      expect(
        (await none.service.forThread(WS, THREAD, 'MEMBER', NOW)).contact
          .lastTemplateLanguage,
      ).toBeNull();
    });
  });

  describe('cannot send', () => {
    it('an APPROVED multi-product template says so', async () => {
      const mpm = row('catalog_list', {
        templateType: 'CATALOG',
        spec: null,
        components: [
          { type: 'BODY', text: 'Our picks' },
          { type: 'BUTTONS', buttons: [{ type: 'MPM', text: 'View items' }] },
        ],
      });
      const { service } = build({ templates: [mpm] });
      const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
      expect(out.groups.ready).toEqual([]);
      expect(lines(out.groups.cantSend)).toEqual([
        'Multi-product messages can’t be sent from Inbox yet',
      ]);
    });

    it('an APPROVED template Schedura can’t build shows the WhatsApp Manager line', async () => {
      const carousel = row('product_carousel', {
        templateType: 'OTHER',
        spec: null,
        components: [{ type: 'BODY', text: 'Look' }],
      });
      const { service } = build({ templates: [carousel] });
      const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
      expect(lines(out.groups.cantSend)).toEqual([
        'Made in WhatsApp Manager in a form Schedura can’t send',
      ]);
    });

    describe('a row from before migration 0109 (template_type NULL)', () => {
      const legacy = (name: string, components: unknown[]) =>
        row(name, {
          templateType: null,
          spec: null,
          category: 'MARKETING',
          components: components as WhatsAppMessageTemplate['components'],
        });

      it('a legacy multi-product template is cannot-send, never ready', async () => {
        const mpm = legacy('legacy_catalog_list', [
          { type: 'BODY', text: 'Our picks' },
          { type: 'BUTTONS', buttons: [{ type: 'MPM', text: 'View items' }] },
        ]);
        const { service } = build({ templates: [mpm] });
        const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
        expect(out.groups.ready).toEqual([]);
        expect(out.groups.cantSend).toHaveLength(1);
        expect(out.groups.cantSend[0]).toMatchObject({
          type: 'CATALOG',
          line: 'Multi-product messages can’t be sent from Inbox yet',
        });
      });

      it('a legacy product carousel is cannot-send, never ready', async () => {
        const carousel = legacy('legacy_product_carousel', [
          { type: 'BODY', text: 'Products' },
          {
            type: 'CAROUSEL',
            cards: [
              { components: [{ type: 'HEADER', format: 'PRODUCT' }] },
              { components: [{ type: 'HEADER', format: 'PRODUCT' }] },
            ],
          },
        ]);
        const { service } = build({ templates: [carousel] });
        const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
        expect(out.groups.ready).toEqual([]);
        expect(lines(out.groups.cantSend)).toEqual([
          'Made in WhatsApp Manager in a form Schedura can’t send',
        ]);
      });

      it('a legacy plain text template is ready, and says DEFAULT, not OTHER', async () => {
        const plain = legacy('legacy_plain', [
          { type: 'BODY', text: 'Hello there' },
        ]);
        const { service } = build({ templates: [plain] });
        const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
        expect(out.groups.cantSend).toEqual([]);
        expect(out.groups.ready).toHaveLength(1);
        expect(out.groups.ready[0]).toMatchObject({ type: 'DEFAULT' });
      });
    });

    it('a pause with no end time reads "Paused · quality low"', async () => {
      const { service } = build({
        templates: [row('new_menu', { status: 'PAUSED', pausedUntil: null })],
      });
      const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
      expect(lines(out.groups.cantSend)).toEqual(['Paused · quality low']);
    });

    it('a disabled template says "Disabled by Meta"', async () => {
      const { service } = build({
        templates: [row('old_promo', { status: 'DISABLED' })],
      });
      const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
      expect(lines(out.groups.cantSend)).toEqual(['Disabled by Meta']);
    });

    it('cantSend is ordered by name', async () => {
      const { service } = build({
        templates: [
          row('b_disabled', { status: 'DISABLED' }),
          row('a_paused', { status: 'PAUSED' }),
        ],
      });
      const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
      expect(names(out.groups.cantSend)).toEqual(['a_paused', 'b_disabled']);
    });
  });

  describe('items', () => {
    it('needsInput counts what the agent must fill', async () => {
      const { service } = build();
      const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
      const byName = new Map(
        [...out.groups.usedWithContact, ...out.groups.ready].map((i) => [
          i.name,
          i,
        ]),
      );
      expect(byName.get('pickup_reminder')?.needsInput).toBe(0);
      expect(byName.get('order_confirmation')?.needsInput).toBe(1);
    });

    it('carries the language view, type, spec, preview and when it was last sent', async () => {
      const { service } = build();
      const out = await service.forThread(WS, THREAD, 'MEMBER', NOW);
      const used = out.groups.usedWithContact[0];
      expect(used).toMatchObject({
        id: ORDER.id,
        language: 'en_US',
        status: 'APPROVED',
        uiStatus: 'active',
        category: 'UTILITY',
        name: 'order_confirmation',
        type: 'DEFAULT',
        lastSentToContactAt: '2026-12-02T15:00:00.000Z',
      });
      expect(used.spec).toBe(ORDER.spec);
      expect(used.preview.body).toBeDefined();
      expect(out.groups.ready[0].lastSentToContactAt).toBeNull();
    });

    it('builds the language view with the viewer of the caller’s role', async () => {
      const member = build();
      await member.service.forThread(WS, THREAD, 'MEMBER', NOW);
      expect(member.reads.presentCtx).toHaveBeenCalledWith(
        WS,
        expect.any(Array),
        { canManage: true },
        NOW,
      );
      const guest = build();
      await guest.service.forThread(WS, THREAD, 'GUEST', NOW);
      expect(guest.reads.presentCtx.mock.calls[0][2]).toEqual({
        canManage: false,
      });
    });
  });

  describe('the thread', () => {
    it('a channel that is not WhatsApp is 404 WABA_NOT_FOUND', async () => {
      const { service, reads } = build({
        channel: { platform: 'instagram', metadata: { wabaId: WABA } },
      });
      await expect(
        service.forThread(WS, THREAD, 'MEMBER', NOW),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'WABA_NOT_FOUND' },
      });
      expect(reads.presentCtx).not.toHaveBeenCalled();
    });

    it('a channel of another workspace (no row) is 404', async () => {
      const { service } = build({ channel: null });
      await expect(
        service.forThread(WS, THREAD, 'MEMBER', NOW),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('a WhatsApp channel with no WABA is 404', async () => {
      const { service } = build({
        channel: { platform: 'whatsapp', metadata: {} },
      });
      await expect(
        service.forThread(WS, THREAD, 'MEMBER', NOW),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('a malformed thread key is 400', async () => {
      const { service } = build();
      await expect(
        service.forThread(WS, 'nonsense', 'MEMBER', NOW),
      ).rejects.toMatchObject({ status: 400 });
    });
  });
});
