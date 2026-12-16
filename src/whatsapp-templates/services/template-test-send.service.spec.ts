import { HttpException } from '@nestjs/common';
import { MetaGraphError, metaNetworkError } from '../../channels/services/meta-graph';
import type { WhatsAppMessageTemplate } from '../../drizzle/schema/whatsapp-templates.schema';
import { templateError } from '../whatsapp-template-errors';
import {
  TEST_SEND_LIMIT,
  TemplateTestSendService,
  testSendKey,
} from './template-test-send.service';

// No HTTP: WhatsAppService, ChannelService and Redis are stubs. Both fetches
// are guarded anyway so a stray Graph call fails loudly and is counted.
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
const WABA = 'waba-1';
// A real, valid US number (libphonenumber's own example).
const TO = '+12133734253';
const TO_WA_ID = '12133734253';

function rowOf(over: Partial<WhatsAppMessageTemplate> = {}) {
  return {
    id: ID,
    workspaceId: WS,
    wabaId: WABA,
    metaTemplateId: 'meta-1',
    name: 'order_confirmation',
    language: 'en_US',
    category: 'UTILITY',
    status: 'APPROVED',
    parameterFormat: 'POSITIONAL',
    templateType: 'DEFAULT',
    spec: null,
    pausedUntil: null,
    components: [
      { type: 'BODY', text: 'Hi {{1}}, your order {{2}} is ready.' },
    ],
    ...over,
  } as unknown as WhatsAppMessageTemplate;
}

const VALUES = {
  variables: [
    { component: 'BODY' as const, key: '1', value: 'Amy' },
    { component: 'BODY' as const, key: '2', value: '#1042' },
  ],
};
const BODY = { channelId: 41, to: TO, values: VALUES };

function channelOf(id: number, wabaId: string, phoneNumberId: string) {
  return {
    id,
    platformAccountId: phoneNumberId,
    metadata: { wabaId, phoneNumberId },
  };
}

function metaError(code: number | null) {
  return new MetaGraphError({
    httpStatus: 400,
    code,
    subcode: null,
    type: 'OAuthException',
    message: 'raw meta text',
    userTitle: null,
    userMessage: null,
    fbtraceId: null,
  });
}

describe('TemplateTestSendService', () => {
  const db = {
    select: jest.fn(() => ({
      from: () => ({
        where: () => ({ limit: () => Promise.resolve([{ timezone: 'UTC' }]) }),
      }),
    })),
    insert: jest.fn(),
  };
  const redis = { eval: jest.fn() };
  const reads = { findRowInWorkspace: jest.fn() };
  const channels = { getWorkspaceChannels: jest.fn(), getAccessToken: jest.fn() };
  const whatsapp = { sendTemplate: jest.fn() };
  const events = { record: jest.fn() };
  let service: TemplateTestSendService;

  beforeEach(() => {
    jest.clearAllMocks();
    redis.eval.mockResolvedValue(1);
    reads.findRowInWorkspace.mockResolvedValue(rowOf());
    channels.getWorkspaceChannels.mockResolvedValue([
      channelOf(41, WABA, '1010'),
      channelOf(42, 'waba-2', '2020'),
    ]);
    channels.getAccessToken.mockResolvedValue('tok');
    whatsapp.sendTemplate.mockResolvedValue({ messageId: 'wamid.1' });
    events.record.mockResolvedValue(undefined);
    service = new TemplateTestSendService(
      db as never,
      redis as never,
      reads as never,
      channels as never,
      whatsapp as never,
      events as never,
    );
  });

  async function failure(run: Promise<unknown>): Promise<HttpException> {
    try {
      await run;
    } catch (err) {
      return err as HttpException;
    }
    throw new Error('expected the call to fail');
  }

  const body = (e: HttpException) =>
    e.getResponse() as Record<string, any>;

  const send = (over: Record<string, unknown> = {}) =>
    service.send(WS, USER, ID, { ...BODY, ...over } as never);

  it('sends the test, records test_sent without the number, writes no inbox row', async () => {
    await expect(send()).resolves.toEqual({ messageId: 'wamid.1' });
    expect(channels.getAccessToken).toHaveBeenCalledWith(41, WS);
    expect(whatsapp.sendTemplate).toHaveBeenCalledWith(
      'tok',
      '1010',
      TO_WA_ID,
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
    );
    expect(events.record).toHaveBeenCalledWith(db, {
      templateId: ID,
      workspaceId: WS,
      type: 'test_sent',
      data: { channelId: 41 },
      actorUserId: USER,
    });
    expect(JSON.stringify(events.record.mock.calls)).not.toContain(TO_WA_ID);
    expect(db.insert).not.toHaveBeenCalled();
    expect(mockFetchCalls.n + mockUndiciCalls.n).toBe(0);
  });

  it('strips spaces and dashes from the number before it reaches Meta', async () => {
    await send({ to: '+1 213-373-4253' });
    expect(whatsapp.sendTemplate.mock.calls[0][2]).toBe(TO_WA_ID);
  });

  it('an AUTHENTICATION template carries the code in the body and the button', async () => {
    reads.findRowInWorkspace.mockResolvedValue(
      rowOf({
        category: 'AUTHENTICATION',
        templateType: 'OTP',
        components: [
          { type: 'BODY', add_security_recommendation: true },
          {
            type: 'BUTTONS',
            buttons: [
              {
                type: 'URL',
                text: 'Copy code',
                url: 'https://www.whatsapp.com/otp/code/?otp_type=COPY_CODE&code=otp{{1}}',
              },
            ],
          },
        ],
      } as never),
    );
    await send({
      values: { variables: [{ component: 'BODY', key: '1', value: '123456' }] },
    });
    const components = whatsapp.sendTemplate.mock.calls[0][5];
    expect(components).toEqual([
      { type: 'body', parameters: [{ type: 'text', text: '123456' }] },
      {
        type: 'button',
        sub_type: 'url',
        index: '0',
        parameters: [{ type: 'text', text: '123456' }],
      },
    ]);
  });

  describe('refusals before the send', () => {
    it('a PENDING template is 409 TEMPLATE_NOT_SENDABLE', async () => {
      reads.findRowInWorkspace.mockResolvedValue(rowOf({ status: 'PENDING' }));
      const e = await failure(send());
      expect(e.getStatus()).toBe(409);
      expect(body(e)).toMatchObject({
        code: 'TEMPLATE_NOT_SENDABLE',
        message: 'Only active templates can be sent.',
        details: { status: 'PENDING' },
      });
      expect(whatsapp.sendTemplate).not.toHaveBeenCalled();
      expect(redis.eval).not.toHaveBeenCalled();
    });

    it('a draft id (no Meta id) is 404 TEMPLATE_NOT_FOUND', async () => {
      reads.findRowInWorkspace.mockResolvedValue(
        rowOf({ metaTemplateId: null, status: 'DRAFT' }),
      );
      const e = await failure(send());
      expect(e.getStatus()).toBe(404);
      expect(body(e).code).toBe('TEMPLATE_NOT_FOUND');
      expect(whatsapp.sendTemplate).not.toHaveBeenCalled();
    });

    it('a template of another workspace is 404 and nothing else is read', async () => {
      reads.findRowInWorkspace.mockRejectedValue(
        templateError('TEMPLATE_NOT_FOUND'),
      );
      const e = await failure(send());
      expect(e.getStatus()).toBe(404);
      expect(reads.findRowInWorkspace).toHaveBeenCalledWith(WS, ID);
      expect(channels.getWorkspaceChannels).not.toHaveBeenCalled();
      expect(whatsapp.sendTemplate).not.toHaveBeenCalled();
    });

    it('a template Schedura cannot send is 409 UNSUPPORTED_TYPE', async () => {
      reads.findRowInWorkspace.mockResolvedValue(
        rowOf({ templateType: 'OTHER' } as never),
      );
      const e = await failure(send());
      expect(e.getStatus()).toBe(409);
      expect(body(e).details).toEqual({
        status: 'APPROVED',
        reason: 'UNSUPPORTED_TYPE',
      });
    });

    it.each(['5550101', '12133734253', '+12', '+abc'])(
      'a number that is not +country code ("%s") is 422 value.phone',
      async (to) => {
        const e = await failure(send({ to }));
        expect(e.getStatus()).toBe(422);
        expect(body(e).code).toBe('VALIDATION_FAILED');
        expect(body(e).details.issues[0]).toMatchObject({
          path: 'to',
          rule: 'value.phone',
        });
        expect(whatsapp.sendTemplate).not.toHaveBeenCalled();
      },
    );

    it('a number of another business account is 422 value.channel', async () => {
      const e = await failure(send({ channelId: 42 }));
      expect(e.getStatus()).toBe(422);
      expect(body(e).details.issues[0]).toMatchObject({
        path: 'channelId',
        rule: 'value.channel',
      });
      expect(whatsapp.sendTemplate).not.toHaveBeenCalled();
    });

    it('a channel that is not active in this workspace is 422 value.channel', async () => {
      const e = await failure(send({ channelId: 99 }));
      expect(body(e).details.issues[0].rule).toBe('value.channel');
    });

    it('a missing value is 422 value.required and costs no slot', async () => {
      const e = await failure(
        send({ values: { variables: [VALUES.variables[0]] } }),
      );
      expect(e.getStatus()).toBe(422);
      expect(body(e).code).toBe('VALIDATION_FAILED');
      expect(body(e).details.issues[0].rule).toBe('value.required');
      expect(redis.eval).not.toHaveBeenCalled();
      expect(whatsapp.sendTemplate).not.toHaveBeenCalled();
    });
  });

  describe('the hourly limit', () => {
    it('counts in one atomic step on the user and clock hour, expiring in an hour', async () => {
      const now = Date.parse('2026-12-15T12:30:00Z');
      jest.useFakeTimers({ now });
      try {
        await send();
      } finally {
        jest.useRealTimers();
      }
      expect(redis.eval).toHaveBeenCalledTimes(1);
      const [script, keys, key, ttl] = redis.eval.mock.calls[0];
      expect(script).toContain("redis.call('INCR', KEYS[1])");
      expect(script).toContain("redis.call('EXPIRE', KEYS[1], ARGV[1])");
      expect(keys).toBe(1);
      expect(key).toBe(`wa-tpl-test:${USER}:${Math.floor(now / 3_600_000)}`);
      expect(key).toBe(testSendKey(USER, now));
      expect(ttl).toBe(3600);
    });

    it('the 10th test goes through, the 11th is 429 RATE_LIMITED and never reaches Meta', async () => {
      redis.eval.mockResolvedValue(TEST_SEND_LIMIT);
      await expect(send()).resolves.toEqual({ messageId: 'wamid.1' });
      expect(whatsapp.sendTemplate).toHaveBeenCalledTimes(1);

      redis.eval.mockResolvedValue(TEST_SEND_LIMIT + 1);
      const e = await failure(send());
      expect(e.getStatus()).toBe(429);
      expect(body(e)).toEqual({
        statusCode: 429,
        code: 'RATE_LIMITED',
        message: 'You can send 10 tests an hour. Try again later.',
      });
      expect(whatsapp.sendTemplate).toHaveBeenCalledTimes(1);
      expect(events.record).toHaveBeenCalledTimes(1);
    });

    it('a Redis outage lets the test through', async () => {
      redis.eval.mockRejectedValue(new Error('ECONNREFUSED'));
      await expect(send()).resolves.toEqual({ messageId: 'wamid.1' });
    });
  });

  describe('Meta failures', () => {
    it('132015 is 422 TEMPLATE_PAUSED in the template envelope, with the detail', async () => {
      whatsapp.sendTemplate.mockRejectedValue(metaError(132015));
      const e = await failure(send());
      expect(e.getStatus()).toBe(422);
      expect(body(e)).toMatchObject({
        statusCode: 422,
        code: 'TEMPLATE_PAUSED',
        message: 'Not sent: order_confirmation is paused by Meta.',
        details: { metaCode: 132015 },
      });
      expect(body(e).details.detail).toContain('Meta error 132015');
      expect(events.record).not.toHaveBeenCalled();
    });

    it('a paused template says when, in the workspace zone', async () => {
      reads.findRowInWorkspace.mockResolvedValue(
        rowOf({ pausedUntil: new Date('2026-12-15T21:20:00Z') }),
      );
      whatsapp.sendTemplate.mockRejectedValue(metaError(132015));
      const e = await failure(send());
      expect(body(e).details.detail).toContain('after 9:20 PM');
    });

    it('an unknown code is 502 PLATFORM_ERROR and never shows Meta’s raw text in the message', async () => {
      whatsapp.sendTemplate.mockRejectedValue(metaError(999999));
      const e = await failure(send());
      expect(e.getStatus()).toBe(502);
      expect(body(e).code).toBe('PLATFORM_ERROR');
      expect(body(e).message).toBe('Not sent: WhatsApp refused it.');
    });

    it('a network drop is 503 META_UNAVAILABLE without the runtime’s text', async () => {
      whatsapp.sendTemplate.mockRejectedValue(
        metaNetworkError(new Error('getaddrinfo ENOTFOUND graph.facebook.com')),
      );
      const e = await failure(send());
      expect(e.getStatus()).toBe(503);
      expect(body(e)).toEqual({
        statusCode: 503,
        code: 'META_UNAVAILABLE',
        message: 'Couldn’t reach Meta. Try again in a moment.',
      });
      expect(JSON.stringify(body(e))).not.toContain('getaddrinfo');
    });

    it('an error that is not Meta’s passes through untouched', async () => {
      const boom = new Error('boom');
      whatsapp.sendTemplate.mockRejectedValue(boom);
      await expect(send()).rejects.toBe(boom);
    });
  });

  it('a failed History write does not fail a delivered test', async () => {
    events.record.mockRejectedValue(new Error('db down'));
    await expect(send()).resolves.toEqual({ messageId: 'wamid.1' });
  });
});
