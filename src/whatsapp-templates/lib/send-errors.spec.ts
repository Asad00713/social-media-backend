import { TEMPLATE_ERRORS, templateError } from '../whatsapp-template-errors';
import type { TemplateCategory } from '../types/template-spec.types';
import {
  metaNetworkError,
  metaGraphErrorFrom,
} from '../../channels/services/meta-graph';
import {
  sendErrorMetaOf,
  sendErrorOf,
  type SendErrorContext,
} from './send-errors';

const ctx = (over: Partial<SendErrorContext> = {}): SendErrorContext => ({
  firstName: 'Amy',
  templateName: 'order_confirmation',
  category: 'UTILITY' as TemplateCategory,
  recipient: '+447700900123',
  pausedUntil: null,
  ...over,
});

describe('sendErrorOf', () => {
  it('131049 on a non-US number is MARKETING_LIMIT', () => {
    expect(
      sendErrorOf({ code: 131049 }, ctx({ category: 'MARKETING' })),
    ).toMatchObject({
      code: 'MARKETING_LIMIT',
      metaCode: 131049,
      title:
        'Not delivered: Amy has had the most marketing messages WhatsApp allows for now.',
      detail:
        'Meta error 131049. Try again after 24 hours, or send a utility template.',
      httpStatus: 422,
      retryable: false,
    });
  });

  it('131049 on a US number with a MARKETING template is US_MARKETING', () => {
    expect(
      sendErrorOf(
        { code: 131049 },
        ctx({ category: 'MARKETING', recipient: '15550188' }),
      ),
    ).toMatchObject({
      code: 'US_MARKETING',
      title:
        'Not delivered: WhatsApp doesn’t deliver marketing messages to US numbers.',
      detail: 'Meta error 131049. Send a utility template instead.',
      httpStatus: 422,
    });
  });

  it('131049 on a US number with a UTILITY template stays MARKETING_LIMIT', () => {
    expect(
      sendErrorOf(
        { code: 131049 },
        ctx({ category: 'UTILITY', recipient: '+15550188' }),
      ).code,
    ).toBe('MARKETING_LIMIT');
  });

  it('131050 is MARKETING_OPTED_OUT', () => {
    expect(sendErrorOf({ code: 131050 }, ctx())).toMatchObject({
      code: 'MARKETING_OPTED_OUT',
      title: 'Not delivered: Amy turned off marketing messages from you.',
      detail:
        'Meta error 131050. Only utility templates and replies reach Amy now.',
    });
  });

  it('132015 names when the pause ends, or says later', () => {
    expect(
      sendErrorOf({ code: 132015 }, ctx({ pausedUntil: '4:20 PM' })),
    ).toMatchObject({
      code: 'TEMPLATE_PAUSED',
      title: 'Not sent: order_confirmation is paused by Meta.',
      detail:
        'Meta error 132015. Its quality is low. Try again after 4:20 PM, or pick another template.',
    });
    expect(sendErrorOf({ code: 132015 }, ctx()).detail).toBe(
      'Meta error 132015. Its quality is low. Try again later, or pick another template.',
    );
  });

  it('132016 is TEMPLATE_DISABLED', () => {
    expect(sendErrorOf({ code: 132016 }, ctx())).toMatchObject({
      code: 'TEMPLATE_DISABLED',
      title: 'Not sent: order_confirmation is disabled.',
      detail: 'Meta error 132016. Edit it in Library and resubmit.',
    });
  });

  it('132001 is TEMPLATE_NOT_FOUND', () => {
    expect(sendErrorOf({ code: 132001 }, ctx())).toMatchObject({
      code: 'TEMPLATE_NOT_FOUND',
      title: 'Not sent: order_confirmation no longer exists at Meta.',
      detail:
        'Meta error 132001. It may have been deleted. Pick another template.',
    });
  });

  it.each([132000, 132005, 132007, 132012, 132018])(
    '%i is TEMPLATE_VALUES_INVALID',
    (code) => {
      expect(sendErrorOf({ code }, ctx())).toMatchObject({
        code: 'TEMPLATE_VALUES_INVALID',
        metaCode: code,
        title: 'Not sent: a value doesn’t fit the template.',
        detail: `Meta error ${code}. Check the values and try again.`,
        httpStatus: 422,
        retryable: false,
      });
    },
  );

  it('131026 is UNDELIVERABLE', () => {
    expect(sendErrorOf({ code: 131026 }, ctx())).toMatchObject({
      code: 'UNDELIVERABLE',
      title: 'Not delivered: this number can’t receive WhatsApp messages.',
      detail:
        'Meta error 131026. The number may not be on WhatsApp, or its WhatsApp needs an update.',
    });
  });

  it.each([
    [
      131048,
      'MESSAGING_LIMIT',
      'Not sent: Meta is limiting messages from this number.',
      'Meta error 131048. Too many recent messages were blocked or reported. Check the quality rating in WhatsApp Manager.',
    ],
    [
      131064,
      'MESSAGING_LIMIT',
      'Not sent: Meta has limited new messages from this account.',
      'Meta error 131064. Some templates had the wrong category. The limit lifts on its own after a while.',
    ],
    [
      131042,
      'PAYMENT_ISSUE',
      'Not sent: there’s a problem with the WhatsApp payment method.',
      'Meta error 131042. Add or fix the payment method in WhatsApp Manager, then try again.',
    ],
    [
      368,
      'ACCOUNT_RESTRICTED',
      'Not sent: Meta has restricted this WhatsApp account.',
      'Meta error 368. See Account quality in WhatsApp Manager.',
    ],
    [
      131031,
      'ACCOUNT_RESTRICTED',
      'Not sent: Meta has restricted this WhatsApp account.',
      'Meta error 131031. See Account quality in WhatsApp Manager.',
    ],
  ])('%i is %s, 422, not retryable', (metaCode, code, title, detail) => {
    expect(sendErrorOf({ code: metaCode }, ctx())).toEqual({
      code,
      title,
      detail,
      httpStatus: 422,
      retryable: false,
      metaCode,
    });
  });

  it('an unmapped code (portfolio limit) falls to PLATFORM_ERROR with Meta’s words', () => {
    expect(
      sendErrorOf({ code: 131999, title: 'Something Meta said' }, ctx()),
    ).toMatchObject({
      code: 'PLATFORM_ERROR',
      metaCode: 131999,
      detail: 'Meta error 131999: Something Meta said.',
    });
  });

  it.each([130429, 131056, 80007])(
    '%i is RATE_LIMITED, 429, retryable',
    (code) => {
      expect(sendErrorOf({ code }, ctx())).toEqual({
        code: 'RATE_LIMITED',
        metaCode: code,
        title: 'Not sent: too many messages right now.',
        detail: `Meta error ${code}. Wait a minute and try again.`,
        httpStatus: 429,
        retryable: true,
      });
    },
  );

  it('anything else is PLATFORM_ERROR with Meta’s title, 502, retryable', () => {
    expect(
      sendErrorOf({ code: 131000, title: 'Something went wrong' }, ctx()),
    ).toEqual({
      code: 'PLATFORM_ERROR',
      metaCode: 131000,
      title: 'Not sent: WhatsApp refused it.',
      detail: 'Meta error 131000: Something went wrong.',
      httpStatus: 502,
      retryable: true,
    });
  });

  it('does not double the full stop of Meta’s title, and falls back to its message', () => {
    expect(
      sendErrorOf({ code: 131000, title: 'Something went wrong.' }, ctx())
        .detail,
    ).toBe('Meta error 131000: Something went wrong.');
    expect(
      sendErrorOf({ code: 131000, message: 'Unexpected' }, ctx()).detail,
    ).toBe('Meta error 131000: Unexpected.');
    expect(sendErrorOf({ code: 131000 }, ctx()).detail).toBe(
      'Meta error 131000.',
    );
  });

  it('a missing Meta code maps to metaCode 0 and PLATFORM_ERROR', () => {
    expect(sendErrorOf({ code: null, title: 'Network' }, ctx())).toMatchObject({
      code: 'PLATFORM_ERROR',
      metaCode: 0,
      httpStatus: 502,
      retryable: true,
    });
  });

  it('every refusal other than rate and platform is 422 and not retryable', () => {
    const refusals = [
      131049, 131050, 132015, 132016, 132001, 132000, 132005, 132007, 132012,
      132018, 131026, 131048, 131064, 131042, 368, 131031,
    ];
    for (const code of refusals) {
      const mapped = sendErrorOf({ code }, ctx());
      expect(mapped.httpStatus).toBe(422);
      expect(mapped.retryable).toBe(false);
    }
  });
});

describe('send error codes of the template envelope', () => {
  it('RATE_LIMITED is a 429 with the test-limit copy', () => {
    const e = templateError('RATE_LIMITED');
    expect(e.getStatus()).toBe(429);
    expect(e.getResponse()).toEqual({
      statusCode: 429,
      code: 'RATE_LIMITED',
      message: 'You can send 10 tests an hour. Try again later.',
    });
  });

  it('TEMPLATE_NOT_SENDABLE keeps BE-1’s copy', () => {
    expect(TEMPLATE_ERRORS.TEMPLATE_NOT_SENDABLE.message).toBe(
      'Only active templates can be sent.',
    );
  });
});

describe('sendErrorMetaOf', () => {
  it('leaves out the runtime text of a dropped connection', () => {
    const meta = sendErrorMetaOf(
      metaNetworkError(new TypeError('fetch failed')),
    );
    expect(meta).toEqual({ code: null, title: null, message: null });
    const mapped = sendErrorOf(meta, ctx());
    expect(JSON.stringify(mapped)).not.toMatch(/fetch failed|getaddrinfo/);
    expect(mapped.detail).toBe('Meta didn’t return an error code.');
  });

  it('reads Meta’s title, else its message, from a Graph failure', () => {
    const withTitle = metaGraphErrorFrom(
      400,
      {
        error: {
          code: 132000,
          message: 'raw',
          error_user_title: 'Count mismatch',
        },
      },
      'x',
    );
    expect(sendErrorMetaOf(withTitle)).toMatchObject({
      code: 132000,
      title: 'Count mismatch',
    });
    const bare = metaGraphErrorFrom(
      400,
      { error: { code: 1, message: 'raw' } },
      'x',
    );
    expect(sendErrorMetaOf(bare)).toMatchObject({ code: 1, title: 'raw' });
  });
});
