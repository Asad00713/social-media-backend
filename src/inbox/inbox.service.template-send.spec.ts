// Inbox template send (BE-3 task 4): the row is found by WABA, its values are
// compiled and rendered by the whatsapp-templates module, Meta's refusals are
// said in spec 5.10's words, and `last_sent_*` is stamped after delivery.
// `db` is a module singleton, so it is mocked with a scripted chainable fake;
// the adapter is a stub, so no request can leave this spec.
import { HttpException, Logger } from '@nestjs/common';

// No real request may leave a test: both fetches are stubbed, and undici's
// calls are counted on a plain counter (restoreAllMocks can't wipe it).
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));

interface UpdateLog {
  setKeys: string[];
  setValues: Record<string, unknown>;
}
const updates: UpdateLog[] = [];
const script: {
  channel: Record<string, unknown>;
  /** Result of a select, by its projected column names. */
  onSelect: (keys: string[]) => Array<Record<string, unknown>>;
  failLastSent: boolean;
  /** The conversation already has an item (false: a chat we are starting). */
  hasItems: boolean;
  /** What the read inside the send lock (the 2nd one) sees; null = as hasItems. */
  hasItemsInLock: boolean | null;
  /** The stored opt-in of the contact, if any. */
  consent: { at: Date; byUserId: string | null } | null;
  /** The Business app contact's full name, if the number is a contact. */
  contactName: string | null;
} = {
  channel: {},
  onSelect: () => [],
  failLastSent: false,
  hasItems: true,
  hasItemsInLock: null,
  consent: null,
  contactName: null,
};
/** Selects the new-chat rules make, by their projection. */
const newChatReads: string[][] = [];

function chain(
  result: () => unknown,
  onCall?: (n: string, a: unknown[]) => void,
) {
  const c: unknown = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === 'then') {
          return (
            res: (v: unknown) => unknown,
            rej: (e: unknown) => unknown,
          ) => {
            try {
              return res(result());
            } catch (e) {
              return rej(e);
            }
          };
        }
        return (...args: unknown[]) => {
          onCall?.(prop, args);
          return c;
        };
      },
    },
  );
  return c;
}

jest.mock('../drizzle/db', () => ({
  db: {
    select: jest.fn((fields?: object) => {
      const keys = Object.keys(fields ?? {});
      if (keys.join() === 'itemId') {
        newChatReads.push(keys);
        const nth = newChatReads.filter((k) => k.join() === 'itemId').length;
        const has =
          nth >= 2 && script.hasItemsInLock !== null
            ? script.hasItemsInLock
            : script.hasItems;
        return chain(() => (has ? [{ itemId: 'item-1' }] : []));
      }
      if (keys.join() === 'at,byUserId') {
        newChatReads.push(keys);
        return chain(() => (script.consent ? [script.consent] : []));
      }
      if (keys.join() === 'fullName') {
        newChatReads.push(keys);
        return chain(() =>
          script.contactName ? [{ fullName: script.contactName }] : [],
        );
      }
      return chain(() => script.onSelect(keys));
    }),
    update: jest.fn(() => {
      const entry: UpdateLog = { setKeys: [], setValues: {} };
      updates.push(entry);
      return chain(
        () => {
          if (script.failLastSent && entry.setKeys.includes('lastSentAt')) {
            throw new Error('db blip');
          }
          return [];
        },
        (name, args) => {
          if (name === 'set') {
            entry.setKeys = Object.keys(args[0] as object);
            entry.setValues = args[0] as Record<string, unknown>;
          }
        },
      );
    }),
    query: {
      socialMediaChannels: {
        findFirst: jest.fn(() => Promise.resolve(script.channel)),
      },
      inboxItems: { findFirst: jest.fn(() => Promise.resolve(undefined)) },
    },
  },
}));

jest.mock('../whatsapp-templates/whatsapp-template-lookup', () => ({
  findTemplateById: jest.fn(),
  findMetaTemplateByName: jest.fn(),
}));

import {
  findMetaTemplateByName,
  findTemplateById,
} from '../whatsapp-templates/whatsapp-template-lookup';
import {
  metaGraphErrorFrom,
  metaNetworkError,
} from '../channels/services/meta-graph';
import { InboxService } from './inbox.service';
import { FakeSendLockRedis } from './testing/fake-send-lock-redis';
import { SendLockService } from './conversations/services/send-lock.service';
import { InboxSendError } from './conversations/lib/send-error';
import { DEFAULT_INBOX_SETTINGS } from './conversations/services/inbox-settings.service';

const byId = findTemplateById as jest.Mock;
const byName = findMetaTemplateByName as jest.Mock;

const WS = 'ws-1';
const USER = 'u1';
const CH = 7;
const WABA = 'waba-1';
const TPL = '33333333-3333-4333-8333-333333333333';
const AT = new Date('2026-10-26T10:00:00.000Z');
const THREAD = `${CH}:1010:15550177`;
const US_THREAD = `${CH}:1010:+15550188`;
const CREATED = {
  platformItemId: 'wamid.1',
  platformParentId: null,
  conversationId: '1010:15550177',
  text: '[template] order_confirmation',
  platformCreatedAt: AT,
};

const ORDER = {
  id: TPL,
  workspaceId: WS,
  // Stored on the lowest number of the WABA, not the one this thread is on.
  channelId: 99,
  wabaId: WABA,
  name: 'order_confirmation',
  language: 'en_US',
  category: 'UTILITY',
  status: 'APPROVED',
  parameterFormat: 'POSITIONAL',
  templateType: 'DEFAULT',
  spec: null,
  pausedUntil: null,
  components: [
    { type: 'BODY', text: 'Hi {{1}}, thanks for your order {{2}}.' },
  ],
};
const VALUES = {
  variables: [
    { component: 'BODY' as const, key: '1', value: 'Amy' },
    { component: 'BODY' as const, key: '2', value: '#1042' },
  ],
};
const PICKUP = {
  ...ORDER,
  id: 'tpl-pickup',
  name: 'pickup_reminder',
  components: [{ type: 'BODY', text: 'Your order is ready for pickup.' }],
};

interface Internals {
  assertWorkspaceAccess(): Promise<void>;
  resolveChannel(): Promise<unknown>;
  loadMyDmIdentity(): Promise<unknown>;
  loadSelfAuthor(): Promise<unknown>;
  emitCounts(): void;
  dmItemToDto(): unknown;
  upsertDm: jest.Mock;
  stampAuthor: jest.Mock;
}

function build(templateImages?: unknown) {
  const adapter = {
    sendTemplateDm: jest.fn(() => Promise.resolve(CREATED)),
    getReplyWindowState: jest.fn(() => Promise.resolve({ canReply: true })),
  };
  const dispatcher = { getDm: jest.fn(() => adapter), supportsDm: jest.fn() };
  const sync = { syncThread: jest.fn(() => Promise.resolve({})) };
  const resync = { enqueue: jest.fn(() => Promise.resolve(undefined)) };
  const settings = {
    get: jest.fn(() =>
      Promise.resolve({ ...DEFAULT_INBOX_SETTINGS, markDoneOnReply: true }),
    ),
  };
  const service = new InboxService(
    { emit: jest.fn() } as never,
    dispatcher as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { countsChanged: jest.fn() } as never,
    sync as never,
    resync as never,
    settings as never,
    { newInbound: jest.fn() } as never,
    new SendLockService(new FakeSendLockRedis()),
    templateImages as never,
  );
  const i = service as unknown as Internals;
  i.assertWorkspaceAccess = () => Promise.resolve(undefined);
  i.resolveChannel = () => Promise.resolve({ platformAccountId: 'acct' });
  i.loadMyDmIdentity = () =>
    Promise.resolve({ platformId: 'acct', handle: 'me' });
  i.loadSelfAuthor = () => Promise.resolve({});
  i.emitCounts = () => undefined;
  i.dmItemToDto = () => ({});
  i.upsertDm = jest.fn(() =>
    Promise.resolve({ id: 'new-row', threadKey: THREAD }),
  );
  i.stampAuthor = jest.fn(() => Promise.resolve(undefined));
  return { service, adapter, sync, resync, upsertDm: i.upsertDm };
}

async function failureOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected the send to fail');
}

const bodyOf = (e: unknown): Record<string, unknown> => {
  expect(e).toBeInstanceOf(HttpException);
  return (e as HttpException).getResponse() as Record<string, unknown>;
};

beforeEach(() => {
  mockUndiciCalls.n = 0;
  updates.length = 0;
  newChatReads.length = 0;
  script.failLastSent = false;
  script.onSelect = () => [];
  script.hasItems = true;
  script.hasItemsInLock = null;
  script.consent = null;
  script.contactName = null;
  script.channel = {
    id: CH,
    workspaceId: WS,
    platform: 'whatsapp',
    platformAccountId: 'acct',
    metadata: { wabaId: WABA },
  };
  byId.mockReset().mockResolvedValue(ORDER);
  byName.mockReset().mockResolvedValue(PICKUP);
  jest
    .spyOn(global, 'fetch')
    .mockRejectedValue(new Error('global fetch is stubbed in this spec'));
});
afterEach(() => {
  jest.restoreAllMocks();
  expect(mockUndiciCalls.n).toBe(0);
});

describe('sendDmTemplate: finding the template', () => {
  it('finds a row stored on another number of the same WABA, by the channel WABA and never the channel', async () => {
    const c = build();
    await c.service.sendDmTemplate(WS, USER, THREAD, {
      templateId: TPL,
      values: VALUES,
    });
    expect(byId).toHaveBeenCalledWith({
      workspaceId: WS,
      wabaId: WABA,
      id: TPL,
    });
    expect(byName).not.toHaveBeenCalled();
    expect(c.adapter.sendTemplateDm).toHaveBeenCalledTimes(1);
  });

  it('a row of another WABA is not found: 404 TEMPLATE_NOT_FOUND, nothing sent', async () => {
    byId.mockResolvedValue(undefined);
    const c = build();
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, THREAD, {
        templateId: TPL,
        values: VALUES,
      }),
    );
    expect((err as HttpException).getStatus()).toBe(404);
    expect(bodyOf(err)).toMatchObject({
      statusCode: 404,
      code: 'TEMPLATE_NOT_FOUND',
    });
    expect(c.adapter.sendTemplateDm).not.toHaveBeenCalled();
  });

  it('a channel with no WABA finds nothing, without a lookup', async () => {
    script.channel = { ...script.channel, metadata: {} };
    const c = build();
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, THREAD, { templateId: TPL }),
    );
    expect(bodyOf(err)).toMatchObject({ code: 'TEMPLATE_NOT_FOUND' });
    expect(byId).not.toHaveBeenCalled();
    expect(byName).not.toHaveBeenCalled();
  });

  it('a null templateId is treated as absent: it never reaches the lookup as "null"', async () => {
    byName.mockResolvedValue(undefined);
    const c = build();
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, THREAD, {
        templateId: null as unknown as string,
        values: null as unknown as undefined,
      }),
    );
    expect(byId).not.toHaveBeenCalled();
    expect((err as HttpException).getStatus()).toBe(404);
    expect(bodyOf(err)).toMatchObject({ code: 'TEMPLATE_NOT_FOUND' });
  });

  it('a null templateId with a name and language falls back to the legacy lookup', async () => {
    const c = build();
    await c.service.sendDmTemplate(WS, USER, THREAD, {
      templateId: null as unknown as string,
      name: 'pickup_reminder',
      language: 'en-US',
    });
    expect(byId).not.toHaveBeenCalled();
    expect(byName).toHaveBeenCalledTimes(1);
  });
});

describe('sendDmTemplate: what cannot be sent', () => {
  it('an AUTHENTICATION template is 422 send.authentication', async () => {
    byId.mockResolvedValue({ ...ORDER, category: 'AUTHENTICATION' });
    const c = build();
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, THREAD, { templateId: TPL }),
    );
    expect((err as HttpException).getStatus()).toBe(422);
    expect(bodyOf(err)).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: {
        issues: [
          {
            path: 'templateId',
            rule: 'send.authentication',
            message: 'Login codes are sent by your app, not from Inbox.',
          },
        ],
      },
    });
    expect(c.adapter.sendTemplateDm).not.toHaveBeenCalled();
  });

  it('a PAUSED template is 409 TEMPLATE_NOT_SENDABLE with its status', async () => {
    byId.mockResolvedValue({ ...ORDER, status: 'PAUSED' });
    const c = build();
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, THREAD, { templateId: TPL }),
    );
    expect((err as HttpException).getStatus()).toBe(409);
    expect(bodyOf(err)).toMatchObject({
      code: 'TEMPLATE_NOT_SENDABLE',
      details: { status: 'PAUSED' },
    });
    expect(c.adapter.sendTemplateDm).not.toHaveBeenCalled();
  });

  it('a multi-product catalog template is 409 with reason UNSUPPORTED_TYPE', async () => {
    byId.mockResolvedValue({
      ...ORDER,
      templateType: 'CATALOG',
      components: [
        { type: 'BODY', text: 'Browse' },
        { type: 'BUTTONS', buttons: [{ type: 'MPM', text: 'View items' }] },
      ],
    });
    const c = build();
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, THREAD, { templateId: TPL }),
    );
    expect((err as HttpException).getStatus()).toBe(409);
    expect(bodyOf(err)).toMatchObject({
      code: 'TEMPLATE_NOT_SENDABLE',
      details: { status: 'APPROVED', reason: 'UNSUPPORTED_TYPE' },
    });
    expect(c.adapter.sendTemplateDm).not.toHaveBeenCalled();
  });

  it('a value that is missing is 422 value.required, nothing sent', async () => {
    const c = build();
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, THREAD, {
        templateId: TPL,
        values: { variables: [VALUES.variables[0]] },
      }),
    );
    expect((err as HttpException).getStatus()).toBe(422);
    expect(bodyOf(err)).toMatchObject({
      details: {
        issues: [
          expect.objectContaining({
            path: 'variables.BODY.2',
            rule: 'value.required',
          }),
        ],
      },
    });
    expect(c.adapter.sendTemplateDm).not.toHaveBeenCalled();
  });
});

describe('sendDmTemplate: a legacy { name, language } body', () => {
  it('sends a template without variables, with the language as en_US and no components', async () => {
    const c = build();
    await c.service.sendDmTemplate(WS, USER, THREAD, {
      name: 'pickup_reminder',
      language: 'en-US',
    });
    expect(byName).toHaveBeenCalledWith({
      workspaceId: WS,
      wabaId: WABA,
      name: 'pickup_reminder',
      language: 'en_US',
    });
    expect(byId).not.toHaveBeenCalled();
    const args = c.adapter.sendTemplateDm.mock.calls[0] as unknown[];
    expect(args[3]).toBe('en_US');
    expect(args[4]).toEqual([]);
    expect(args[5]).toBe('Your order is ready for pickup.');
  });

  it('a template with {{1}} is 422 value.required naming the value, not Meta’s 132000', async () => {
    byName.mockResolvedValue(ORDER);
    const c = build();
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, THREAD, {
        name: 'order_confirmation',
        language: 'en',
      }),
    );
    expect((err as HttpException).getStatus()).toBe(422);
    const issues = (
      bodyOf(err).details as { issues: { path: string; rule: string }[] }
    ).issues;
    expect(issues.map((i) => [i.path, i.rule])).toEqual([
      ['variables.BODY.1', 'value.required'],
      ['variables.BODY.2', 'value.required'],
    ]);
    expect(c.adapter.sendTemplateDm).not.toHaveBeenCalled();
  });

  it('a name with no language (or the reverse) finds nothing', async () => {
    const c = build();
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, THREAD, { name: 'pickup_reminder' }),
    );
    expect(bodyOf(err)).toMatchObject({ code: 'TEMPLATE_NOT_FOUND' });
    expect(byName).not.toHaveBeenCalled();
  });
});

describe('sendDmTemplate: a delivered send', () => {
  it('hands the compiled components and the rendered text to the adapter, and stores that text', async () => {
    const c = build();
    await c.service.sendDmTemplate(WS, USER, THREAD, {
      templateId: TPL,
      values: VALUES,
    });
    expect(c.adapter.sendTemplateDm).toHaveBeenCalledWith(
      expect.anything(),
      '1010:15550177',
      'order_confirmation',
      'en_US',
      [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: 'Amy' },
            { type: 'text', text: '#1042' },
          ],
        },
      ],
      'Hi Amy, thanks for your order #1042.',
    );
    const row = c.upsertDm.mock.calls[0][0] as {
      text: string;
      metadata: {
        template: { name: string };
        delivery: { state: string; at: string; error: unknown };
      };
    };
    expect(row.text).toBe('Hi Amy, thanks for your order #1042.');
    expect(row.text).not.toContain('[template]');
    expect(row.metadata.template.name).toBe('order_confirmation');
    expect(row.metadata.delivery).toEqual({
      state: 'sent',
      at: AT.toISOString(),
      error: null,
    });
  });

  it('takes the per-conversation send lock around the send, with the decoded ids', async () => {
    const events: string[] = [];
    const lock = jest
      .spyOn(SendLockService.prototype, 'withSendLock')
      .mockImplementation(async (_key, _user, fn) => {
        events.push('lock:enter');
        try {
          return await fn();
        } finally {
          events.push('lock:exit');
        }
      });
    const c = build();
    c.adapter.sendTemplateDm.mockImplementation(() => {
      events.push('adapter');
      return Promise.resolve(CREATED);
    });
    await c.service.sendDmTemplate(WS, USER, THREAD, {
      templateId: TPL,
      values: VALUES,
    });
    expect(lock).toHaveBeenCalledTimes(1);
    expect(lock.mock.calls[0][0]).toBe(`${CH}:1010:15550177`);
    expect(lock.mock.calls[0][1]).toBe(USER);
    expect(events).toEqual(['lock:enter', 'adapter', 'lock:exit']);
  });

  it('a send refused before the adapter never takes the lock', async () => {
    const lock = jest.spyOn(SendLockService.prototype, 'withSendLock');
    byId.mockResolvedValue({ ...ORDER, status: 'PAUSED' });
    const c = build();
    await expect(
      c.service.sendDmTemplate(WS, USER, THREAD, {
        templateId: TPL,
        values: VALUES,
      }),
    ).rejects.toBeInstanceOf(HttpException);
    expect(lock).not.toHaveBeenCalled();
  });

  it('stamps last_sent_at and last_sent_by_user_id on the template row', async () => {
    const c = build();
    await c.service.sendDmTemplate(WS, USER, THREAD, {
      templateId: TPL,
      values: VALUES,
    });
    const stamp = updates.find((u) => u.setKeys.includes('lastSentAt'));
    expect(stamp).toBeDefined();
    expect(stamp?.setValues.lastSentByUserId).toBe(USER);
    expect(stamp?.setValues.lastSentAt).toBeInstanceOf(Date);
  });

  it('a failing last_sent update never fails a delivered send (I1)', async () => {
    script.failLastSent = true;
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const c = build();
    await expect(
      c.service.sendDmTemplate(WS, USER, THREAD, {
        templateId: TPL,
        values: VALUES,
      }),
    ).resolves.toBeDefined();
    expect(c.adapter.sendTemplateDm).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        'template last sent failed after a delivered send',
      ),
    );
  });
});

describe('sendDmTemplate: Meta refuses', () => {
  const meta = (code: number | null, message = 'raw') =>
    metaGraphErrorFrom(400, { error: { code, message } }, 'x');
  const sendError = (e: unknown) => {
    expect(e).toBeInstanceOf(InboxSendError);
    const ex = e as InboxSendError;
    return { status: ex.getStatus(), body: ex.getResponse() };
  };

  it('131049 to a US number on a MARKETING template is 422 US_MARKETING, and no row is written', async () => {
    byId.mockResolvedValue({ ...ORDER, category: 'MARKETING' });
    const c = build();
    c.adapter.sendTemplateDm.mockRejectedValueOnce(meta(131049));
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, US_THREAD, {
        templateId: TPL,
        values: VALUES,
      }),
    );
    expect(sendError(err)).toEqual({
      status: 422,
      body: {
        code: 'US_MARKETING',
        message:
          'Not delivered: WhatsApp doesn’t deliver marketing messages to US numbers.',
        retryable: false,
        metaCode: 131049,
        detail: 'Meta error 131049. Send a utility template instead.',
      },
    });
    expect(c.upsertDm).not.toHaveBeenCalled();
    expect(updates.some((u) => u.setKeys.includes('lastSentAt'))).toBe(false);
  });

  it('names the contact by the first word of their latest inbound name', async () => {
    script.onSelect = (keys) =>
      keys.includes('displayName')
        ? [{ displayName: 'Amy Lee', handle: '15550177' }]
        : [];
    const c = build();
    c.adapter.sendTemplateDm.mockRejectedValueOnce(meta(131050));
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, THREAD, {
        templateId: TPL,
        values: VALUES,
      }),
    );
    expect(sendError(err).body).toMatchObject({
      code: 'MARKETING_OPTED_OUT',
      message: 'Not delivered: Amy turned off marketing messages from you.',
    });
  });

  it('falls back to the handle when the contact has no name', async () => {
    script.onSelect = (keys) =>
      keys.includes('displayName')
        ? [{ displayName: null, handle: '15550177' }]
        : [];
    const c = build();
    c.adapter.sendTemplateDm.mockRejectedValueOnce(meta(131050));
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, THREAD, {
        templateId: TPL,
        values: VALUES,
      }),
    );
    expect(sendError(err).body).toMatchObject({
      message:
        'Not delivered: 15550177 turned off marketing messages from you.',
    });
  });

  it('132015 says when the pause ends, in the workspace time zone', async () => {
    byId.mockResolvedValue({
      ...ORDER,
      pausedUntil: new Date('2026-12-12T11:20:00.000Z'),
    });
    script.onSelect = (keys) =>
      keys.includes('timezone') ? [{ timezone: 'Asia/Karachi' }] : [];
    const c = build();
    c.adapter.sendTemplateDm.mockRejectedValueOnce(meta(132015));
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, THREAD, {
        templateId: TPL,
        values: VALUES,
      }),
    );
    expect(sendError(err).body).toMatchObject({
      code: 'TEMPLATE_PAUSED',
      detail:
        'Meta error 132015. Its quality is low. Try again after 4:20 PM, or pick another template.',
    });
  });

  it('code 190 keeps today’s CHANNEL_DISCONNECTED', async () => {
    const c = build();
    c.adapter.sendTemplateDm.mockRejectedValueOnce(
      meta(190, 'Error validating access token: Session has expired'),
    );
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, THREAD, {
        templateId: TPL,
        values: VALUES,
      }),
    );
    expect(sendError(err)).toMatchObject({
      status: 409,
      body: { code: 'CHANNEL_DISCONNECTED', retryable: false },
    });
  });

  it.each([
    ['fetch failed', new TypeError('fetch failed')],
    ['getaddrinfo', new Error('getaddrinfo ENOTFOUND graph.facebook.com')],
    ['connect ETIMEDOUT', new Error('connect ETIMEDOUT 157.240.1.1:443')],
  ])(
    'a dropped connection (%s) says "Couldn’t reach WhatsApp", never the runtime’s text',
    async (_label, cause) => {
      const c = build();
      c.adapter.sendTemplateDm.mockRejectedValueOnce(metaNetworkError(cause));
      const err = await failureOf(
        c.service.sendDmTemplate(WS, USER, THREAD, {
          templateId: TPL,
          values: VALUES,
        }),
      );
      const { status, body } = sendError(err);
      expect(status).toBe(502);
      expect(body).toEqual({
        code: 'PLATFORM_ERROR',
        message: 'Couldn’t reach WhatsApp. Try again.',
        retryable: true,
      });
      const text = JSON.stringify(body);
      expect(text).not.toContain('fetch failed');
      expect(text).not.toContain('getaddrinfo');
      expect(text).not.toContain('ETIMEDOUT');
      expect(text).not.toContain('Meta error');
      expect(body).not.toHaveProperty('metaCode');
      expect(c.upsertDm).not.toHaveBeenCalled();
    },
  );

  it('a non-Meta error keeps today’s shaping', async () => {
    const c = build();
    c.adapter.sendTemplateDm.mockRejectedValueOnce(
      new Error('Request failed with status code 500'),
    );
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, THREAD, {
        templateId: TPL,
        values: VALUES,
      }),
    );
    expect(sendError(err)).toMatchObject({
      status: 502,
      body: { code: 'PLATFORM_ERROR', retryable: true },
    });
  });
});

describe('sendDmTemplate: a chat we start (no item yet)', () => {
  const PK_THREAD = `${CH}:1010:923001234567`;
  const PK_CREATED = { ...CREATED, conversationId: '1010:923001234567' };
  const CONSENT = { at: AT, byUserId: USER };
  type Internal = { finishDmSend: (...a: unknown[]) => Promise<unknown> };
  const recipientOf = (c: ReturnType<typeof build>): unknown =>
    (
      (c.upsertDm.mock.calls[0] as unknown[])[0] as {
        metadata: Record<string, unknown>;
      }
    ).metadata.recipient;

  it('with no opt-in on record is 422 CONSENT_REQUIRED: no lock, no Meta call, no row', async () => {
    script.hasItems = false;
    const lock = jest.spyOn(SendLockService.prototype, 'withSendLock');
    const c = build();
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, PK_THREAD, {
        templateId: TPL,
        values: VALUES,
      }),
    );
    expect((err as HttpException).getStatus()).toBe(422);
    expect(bodyOf(err)).toEqual({
      statusCode: 422,
      code: 'CONSENT_REQUIRED',
      message: 'Confirm this person agreed to get WhatsApp messages from you.',
    });
    expect(c.adapter.sendTemplateDm).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
    expect(c.upsertDm).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('a BSUID thread with no item and no opt-in is refused the same way', async () => {
    script.hasItems = false;
    const c = build();
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, `${CH}:1010:US.7`, {
        templateId: TPL,
        values: VALUES,
      }),
    );
    expect(bodyOf(err)).toMatchObject({ code: 'CONSENT_REQUIRED' });
    expect(c.adapter.sendTemplateDm).not.toHaveBeenCalled();
  });

  it('an AUTHENTICATION template is still 422 send.authentication, before the opt-in check', async () => {
    script.hasItems = false;
    byId.mockResolvedValue({ ...ORDER, category: 'AUTHENTICATION' });
    const c = build();
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, PK_THREAD, { templateId: TPL }),
    );
    expect((err as HttpException).getStatus()).toBe(422);
    expect(bodyOf(err)).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: {
        issues: [{ path: 'templateId', rule: 'send.authentication' }],
      },
    });
    expect(c.adapter.sendTemplateDm).not.toHaveBeenCalled();
    expect(newChatReads).toEqual([]);
  });

  it('with an opt-in it sends and names the recipient: +number and the Business app name', async () => {
    script.hasItems = false;
    script.consent = CONSENT;
    script.contactName = 'Pablo Morales';
    const c = build();
    c.adapter.sendTemplateDm.mockResolvedValueOnce(PK_CREATED);
    const finish = jest.spyOn(c.service as unknown as Internal, 'finishDmSend');
    await c.service.sendDmTemplate(WS, USER, PK_THREAD, {
      templateId: TPL,
      values: VALUES,
    });
    expect(c.adapter.sendTemplateDm).toHaveBeenCalledTimes(1);
    expect(recipientOf(c)).toEqual({
      handle: '+923001234567',
      name: 'Pablo Morales',
    });
    expect(finish.mock.calls[0][2]).toMatchObject({
      channelId: CH,
      conversationId: '1010:923001234567',
    });
  });

  it('a number that is not a Business app contact is named by its number alone', async () => {
    script.hasItems = false;
    script.consent = CONSENT;
    const c = build();
    c.adapter.sendTemplateDm.mockResolvedValueOnce(PK_CREATED);
    await c.service.sendDmTemplate(WS, USER, PK_THREAD, {
      templateId: TPL,
      values: VALUES,
    });
    expect(recipientOf(c)).toEqual({ handle: '+923001234567', name: null });
  });

  it('a chat a teammate started while we waited for the lock is 409 CHAT_ALREADY_STARTED: no Meta call, no row', async () => {
    script.hasItems = false;
    script.hasItemsInLock = true;
    script.consent = CONSENT;
    const c = build();
    const err = await failureOf(
      c.service.sendDmTemplate(WS, USER, PK_THREAD, {
        templateId: TPL,
        values: VALUES,
      }),
    );
    expect((err as HttpException).getStatus()).toBe(409);
    expect(bodyOf(err)).toEqual({
      statusCode: 409,
      code: 'CHAT_ALREADY_STARTED',
      message: 'A teammate just messaged this person. Open the chat.',
    });
    expect(c.adapter.sendTemplateDm).not.toHaveBeenCalled();
    expect(c.upsertDm).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('a new chat nobody else started still sends exactly once', async () => {
    script.hasItems = false;
    script.hasItemsInLock = false;
    script.consent = CONSENT;
    const c = build();
    c.adapter.sendTemplateDm.mockResolvedValueOnce(PK_CREATED);
    await c.service.sendDmTemplate(WS, USER, PK_THREAD, {
      templateId: TPL,
      values: VALUES,
    });
    expect(c.adapter.sendTemplateDm).toHaveBeenCalledTimes(1);
    expect(newChatReads.filter((k) => k.join() === 'itemId')).toHaveLength(2);
  });

  it('a thread with an item needs no opt-in and stores no recipient, as before', async () => {
    script.hasItems = true;
    const c = build();
    await c.service.sendDmTemplate(WS, USER, THREAD, {
      templateId: TPL,
      values: VALUES,
    });
    expect(c.adapter.sendTemplateDm).toHaveBeenCalledTimes(1);
    expect(recipientOf(c)).toBeUndefined();
    expect(newChatReads).toEqual([['itemId']]);
  });
});

describe('sendDmTemplate: the conversation Meta delivered to', () => {
  // Typed without Brazil's ninth digit; Meta answers with the canonical wa_id.
  const TYPED = `${CH}:1010:551187654321`;
  const CANONICAL = { ...CREATED, conversationId: '1010:5511987654321' };
  type Internal = { finishDmSend: (...a: unknown[]) => Promise<unknown> };

  it('stores, syncs and answers with the canonical conversation, not the typed one', async () => {
    script.hasItems = false;
    script.consent = { at: AT, byUserId: USER };
    const c = build();
    c.adapter.sendTemplateDm.mockResolvedValueOnce(CANONICAL);
    const finish = jest.spyOn(c.service as unknown as Internal, 'finishDmSend');
    await c.service.sendDmTemplate(WS, USER, TYPED, {
      templateId: TPL,
      values: VALUES,
    });
    // Sent to what was typed; Meta decides where it lands.
    expect((c.adapter.sendTemplateDm.mock.calls[0] as unknown[])[1]).toBe(
      '1010:551187654321',
    );
    const row = (c.upsertDm.mock.calls[0] as unknown[])[0] as {
      conversationId: string;
      metadata: { recipient: unknown };
    };
    expect(row.conversationId).toBe('1010:5511987654321');
    expect(row.metadata.recipient).toEqual({
      handle: '+5511987654321',
      name: null,
    });
    expect(finish.mock.calls[0][2]).toMatchObject({
      conversationId: '1010:5511987654321',
    });
  });

  it('with no row recorded, the resync it queues is for the canonical thread', async () => {
    const c = build();
    c.upsertDm.mockResolvedValueOnce(null);
    c.adapter.sendTemplateDm.mockResolvedValueOnce(CANONICAL);
    const res = (await c.service.sendDmTemplate(WS, USER, TYPED, {
      templateId: TPL,
      values: VALUES,
    })) as { id: string };
    expect(res.id).toBeDefined();
    expect(c.resync.enqueue).toHaveBeenCalledWith(
      WS,
      `${CH}:1010:5511987654321`,
      expect.objectContaining({ kind: 'outbound' }),
    );
    expect(c.resync.enqueue).not.toHaveBeenCalledWith(
      WS,
      TYPED,
      expect.anything(),
    );
  });
});

describe('sendDmTemplate: header pictures WhatsApp would refuse', () => {
  const WEBP_LINK = 'https://pub.r2.dev/whatsapp/template-media/ws/a/promo.jpg';
  const JPEG_COPY = 'https://pub.r2.dev/derived/ig-jpeg/abc.jpg';
  const PROMO = {
    ...ORDER,
    id: TPL,
    name: 'promo',
    components: [
      { type: 'HEADER', format: 'IMAGE' },
      { type: 'BODY', text: 'Flat 40% off.' },
    ],
  };

  it('a header picture goes to Meta as the link TemplateImageService gives', async () => {
    byId.mockResolvedValue(PROMO);
    const images = {
      sendableValues: jest.fn((v: { header?: unknown }) =>
        Promise.resolve({ ...v, header: { media: { link: JPEG_COPY } } }),
      ),
    };
    const c = build(images);
    await c.service.sendDmTemplate(WS, USER, THREAD, {
      templateId: TPL,
      values: { header: { media: { link: WEBP_LINK } }, variables: [] },
    });
    expect(images.sendableValues).toHaveBeenCalledWith({
      header: { media: { link: WEBP_LINK } },
      variables: [],
    });
    const components = JSON.stringify(
      (c.adapter.sendTemplateDm.mock.calls[0] as unknown[])[4],
    );
    expect(components).toContain(JPEG_COPY);
    expect(components).not.toContain(WEBP_LINK);
  });
});
