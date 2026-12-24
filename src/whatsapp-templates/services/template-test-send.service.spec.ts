import { whatsappSendLedger } from '../../drizzle/schema/whatsapp-campaigns.schema';
import { HttpException } from '@nestjs/common';
import {
  MetaGraphError,
  metaNetworkError,
} from '../../channels/services/meta-graph';
import type { WhatsAppMessageTemplate } from '../../drizzle/schema/whatsapp-templates.schema';
import { templateError } from '../whatsapp-template-errors';
import {
  TEST_SEND_LIMIT,
  TemplateTestSendService,
  maskRecipient,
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
  const channels = {
    getWorkspaceChannels: jest.fn(),
    getAccessToken: jest.fn(),
  };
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

  const body = (e: HttpException) => e.getResponse() as Record<string, any>;

  const send = (over: Record<string, unknown> = {}) =>
    service.send(WS, USER, ID, { ...BODY, ...over } as never);

  it('sends the test, records test_sent with the masked number, writes no inbox row', async () => {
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
      data: { channelId: 41, recipient: '+1••••••4253', result: 'sent' },
      actorUserId: USER,
    });
    expect(JSON.stringify(events.record.mock.calls)).not.toContain(TO_WA_ID);
    expect(JSON.stringify(events.record.mock.calls)).not.toContain(
      '2133734253',
    );
    // Only the count for Meta's daily limit.
    expect(db.insert.mock.calls).toEqual([[whatsappSendLedger]]);
    expect(mockFetchCalls.n + mockUndiciCalls.n).toBe(0);
  });

  it('also logs one structured line, with the masked number and never the full one', async () => {
    const log = jest
      .spyOn((service as any).logger, 'log')
      .mockImplementation(() => undefined);
    await send();
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0][0]);
    expect(line.startsWith('test_sent ')).toBe(true);
    expect(JSON.parse(line.slice('test_sent '.length))).toEqual({
      userId: USER,
      workspaceId: WS,
      templateId: ID,
      channelId: 41,
      recipient: '+1••••••4253',
      result: 'sent',
    });
    expect(line).not.toContain('2133734253');
  });

  it('logs the line for a refusal too, and still when the History write fails', async () => {
    const log = jest
      .spyOn((service as any).logger, 'log')
      .mockImplementation(() => undefined);
    jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);
    events.record.mockRejectedValue(new Error('db down'));
    whatsapp.sendTemplate.mockRejectedValue(metaError(131026));
    await failure(send());
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0][0]);
    expect(line).toContain('"recipient":"+1••••••4253"');
    expect(line).not.toContain('2133734253');
    expect(line).not.toContain('"result":"sent"');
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

    it('a legacy row with no template_type is judged by its components', async () => {
      reads.findRowInWorkspace.mockResolvedValue(
        rowOf({
          templateType: null,
          category: 'MARKETING',
          components: [
            { type: 'BODY', text: 'Our picks' },
            {
              type: 'BUTTONS',
              buttons: [{ type: 'MPM', text: 'View items' }],
            },
          ],
        } as never),
      );
      const e = await failure(send());
      expect(e.getStatus()).toBe(409);
      expect(body(e).details).toEqual({
        status: 'APPROVED',
        reason: 'UNSUPPORTED_TYPE',
      });
      expect(whatsapp.sendTemplate).not.toHaveBeenCalled();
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

    it('a limiter that errors fails closed: 503, no Meta call, no event', async () => {
      redis.eval.mockRejectedValue(new Error('ECONNREFUSED 10.0.0.5:6379'));
      const e = await failure(send());
      expect(e.getStatus()).toBe(503);
      expect(body(e)).toEqual({
        statusCode: 503,
        code: 'META_UNAVAILABLE',
        message: 'Test sends are unavailable right now. Try again in a minute.',
      });
      expect(JSON.stringify(body(e))).not.toContain('ECONNREFUSED');
      expect(whatsapp.sendTemplate).not.toHaveBeenCalled();
      expect(events.record).not.toHaveBeenCalled();
    });

    it('a limiter that never answers (Redis down, command queued) is 503 after the timeout', async () => {
      jest.useFakeTimers();
      try {
        redis.eval.mockReturnValue(new Promise(() => undefined));
        const pending = failure(send());
        // The timer starts once send() reaches the limiter; step past it.
        for (let i = 0; i < 3; i++) {
          await jest.advanceTimersByTimeAsync(1000);
        }
        const e = await pending;
        expect(e.getStatus()).toBe(503);
        expect(body(e)).toEqual({
          statusCode: 503,
          code: 'META_UNAVAILABLE',
          message:
            'Test sends are unavailable right now. Try again in a minute.',
        });
        expect(whatsapp.sendTemplate).not.toHaveBeenCalled();
        expect(events.record).not.toHaveBeenCalled();
        // The race left no timer behind.
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('a limiter that answers in time leaves no timer behind', async () => {
      jest.useFakeTimers();
      try {
        await send();
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('a limiter that answers lets the send proceed', async () => {
      redis.eval.mockResolvedValue(1);
      await expect(send()).resolves.toEqual({ messageId: 'wamid.1' });
      expect(whatsapp.sendTemplate).toHaveBeenCalledTimes(1);
    });

    it('logs only the error name when the limiter fails', async () => {
      const warn = jest
        .spyOn((service as any).logger, 'warn')
        .mockImplementation(() => undefined);
      redis.eval.mockRejectedValue(new Error('secret host 10.0.0.5'));
      await failure(send());
      expect(warn).toHaveBeenCalledWith('test-send limiter unavailable: Error');
    });

    it('a test the limiter refuses (429) leaves no audit event', async () => {
      redis.eval.mockResolvedValue(TEST_SEND_LIMIT + 1);
      await failure(send());
      expect(events.record).not.toHaveBeenCalled();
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
    });

    it('a paused template says when, in the workspace zone', async () => {
      reads.findRowInWorkspace.mockResolvedValue(
        rowOf({ pausedUntil: new Date('2026-12-15T21:20:00Z') }),
      );
      whatsapp.sendTemplate.mockRejectedValue(metaError(132015));
      const e = await failure(send());
      expect(body(e).details.detail).toContain('after 9:20 PM');
    });

    it('an unknown code is 502 PLATFORM_ERROR: the message is ours, Meta’s own words only in details.detail', async () => {
      whatsapp.sendTemplate.mockRejectedValue(metaError(999999));
      const e = await failure(send());
      expect(e.getStatus()).toBe(502);
      expect(body(e).code).toBe('PLATFORM_ERROR');
      expect(body(e).message).toBe('Not sent: WhatsApp refused it.');
      expect(body(e).message).not.toContain('raw meta text');
      // The shared Inbox mapping puts Meta's text (with its code) in `detail`.
      expect(body(e).details).toEqual({
        detail: 'Meta error 999999: raw meta text.',
        metaCode: 999999,
      });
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

  describe('the audit event', () => {
    it('stores the actor and the masked recipient, never the full number', async () => {
      await send();
      const event = events.record.mock.calls[0][1];
      expect(event.actorUserId).toBe(USER);
      expect(event.data.recipient).toBe('+1••••••4253');
      expect(JSON.stringify(event)).not.toContain('12133734253');
      expect(JSON.stringify(event)).not.toContain('133734253');
    });

    it('a Meta refusal is recorded with its error code, still masked', async () => {
      whatsapp.sendTemplate.mockRejectedValue(metaError(132015));
      await failure(send());
      expect(events.record).toHaveBeenCalledWith(db, {
        templateId: ID,
        workspaceId: WS,
        type: 'test_sent',
        data: {
          channelId: 41,
          recipient: '+1••••••4253',
          result: 'TEMPLATE_PAUSED',
        },
        actorUserId: USER,
      });
    });

    it('a network drop is recorded as META_UNAVAILABLE', async () => {
      whatsapp.sendTemplate.mockRejectedValue(
        metaNetworkError(new Error('fetch failed')),
      );
      await failure(send());
      expect(events.record.mock.calls[0][1].data.result).toBe(
        'META_UNAVAILABLE',
      );
    });

    it('an error that is not Meta’s is recorded as INTERNAL_ERROR and still thrown', async () => {
      const boom = new Error('boom');
      whatsapp.sendTemplate.mockRejectedValue(boom);
      await expect(send()).rejects.toBe(boom);
      expect(events.record.mock.calls[0][1].data.result).toBe('INTERNAL_ERROR');
    });

    it('a token failure still leaves an audit event, burns no slot and never calls Meta', async () => {
      const boom = new Error('token store down');
      channels.getAccessToken.mockRejectedValue(boom);
      await expect(send()).rejects.toBe(boom);
      expect(redis.eval).not.toHaveBeenCalled();
      expect(whatsapp.sendTemplate).not.toHaveBeenCalled();
      expect(events.record.mock.calls[0][1]).toMatchObject({
        type: 'test_sent',
        actorUserId: USER,
        data: { channelId: 41, result: 'INTERNAL_ERROR' },
      });
    });

    it('a refusal before the Meta call writes no event', async () => {
      await failure(send({ channelId: 42 }));
      await failure(send({ to: '5550101' }));
      expect(events.record).not.toHaveBeenCalled();
    });

    it('a failed History write does not change the answer, success or refusal', async () => {
      events.record.mockRejectedValue(new Error('db down'));
      await expect(send()).resolves.toEqual({ messageId: 'wamid.1' });
      whatsapp.sendTemplate.mockRejectedValue(metaError(132015));
      const e = await failure(send());
      expect(body(e).code).toBe('TEMPLATE_PAUSED');
    });
  });

  describe('maskRecipient', () => {
    it.each([
      ['+12133734253', '+1••••••4253'],
      ['+923001234567', '+92••••••4567'],
      ['+442071838750', '+44••••••8750'],
      ['+1 213-373-4253', '+1••••••4253'],
    ])('%s -> %s', (input, masked) => {
      expect(maskRecipient(input)).toBe(masked);
    });

    it('never returns more than the country code and 4 digits', () => {
      expect(maskRecipient('+12133734253').replace(/\D/g, '')).toHaveLength(5);
    });
  });

  it('a failed History write does not fail a delivered test', async () => {
    events.record.mockRejectedValue(new Error('db down'));
    await expect(send()).resolves.toEqual({ messageId: 'wamid.1' });
  });
});
