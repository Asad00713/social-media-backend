import { Logger } from '@nestjs/common';
import {
  MetaGraphError,
  WhatsAppApiError,
  isMetaGraphError,
  isTransientMetaGraphError,
  metaGraphErrorFrom,
  metaNetworkError,
  whatsappGraphBase,
  whatsappGraphVersion,
} from './meta-graph';

describe('whatsappGraphVersion', () => {
  afterEach(() => {
    delete process.env.WHATSAPP_GRAPH_VERSION;
  });

  it('defaults to v27.0', () => expect(whatsappGraphVersion({})).toBe('v27.0'));
  it('uses a well-formed override', () =>
    expect(whatsappGraphVersion({ WHATSAPP_GRAPH_VERSION: 'v21.0' })).toBe(
      'v21.0',
    ));
  it.each(['v21', '21.0', 'latest', ' v21.0'])('falls back on %p', (v) =>
    expect(whatsappGraphVersion({ WHATSAPP_GRAPH_VERSION: v })).toBe('v27.0'),
  );
  it.each(['', '   '])('treats %p as unset: default, no warning', (v) => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    try {
      expect(whatsappGraphVersion({ WHATSAPP_GRAPH_VERSION: v })).toBe('v27.0');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
  it('builds the base URL', () =>
    expect(whatsappGraphBase({})).toBe('https://graph.facebook.com/v27.0'));
  it('reads env on every call, not at import', () => {
    process.env.WHATSAPP_GRAPH_VERSION = 'v23.0';
    expect(whatsappGraphBase()).toBe('https://graph.facebook.com/v23.0');
    delete process.env.WHATSAPP_GRAPH_VERSION;
    expect(whatsappGraphBase()).toBe('https://graph.facebook.com/v27.0');
  });
});

describe('metaGraphErrorFrom', () => {
  it('reads every Graph error field', () => {
    const e = metaGraphErrorFrom(
      400,
      {
        error: {
          message: 'Invalid parameter',
          code: 100,
          error_subcode: 2388024,
          type: 'OAuthException',
          error_user_title: 'Duplicate',
          error_user_msg: 'Name exists',
          fbtrace_id: 'AbC',
        },
      },
      'fallback',
    );
    expect(e).toBeInstanceOf(MetaGraphError);
    expect(e).toBeInstanceOf(WhatsAppApiError);
    expect({ ...e, message: e.message }).toMatchObject({
      httpStatus: 400,
      code: 100,
      subcode: 2388024,
      type: 'OAuthException',
      userTitle: 'Duplicate',
      userMessage: 'Name exists',
      fbtraceId: 'AbC',
      message: 'Invalid parameter',
    });
  });
  it('uses the fallback and nulls when the body has no error', () => {
    const e = metaGraphErrorFrom(502, {}, 'WhatsApp send failed (502)');
    expect(e.message).toBe('WhatsApp send failed (502)');
    expect([e.code, e.subcode, e.type, e.fbtraceId]).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });
  it('keeps a string code out of the numeric field', () =>
    expect(
      metaGraphErrorFrom(400, { error: { code: '100' } }, 'x').code,
    ).toBeNull());
  it('survives a non-object body', () =>
    expect(metaGraphErrorFrom(500, null, 'boom').message).toBe('boom'));
});

describe('metaNetworkError', () => {
  it('keeps the original message, status 0, type NETWORK', () => {
    const e = metaNetworkError(new TypeError('fetch failed'));
    expect([e.message, e.httpStatus, e.type, e.code]).toEqual([
      'fetch failed',
      0,
      'NETWORK',
      null,
    ]);
  });
});

describe('metaNetworkError cause', () => {
  it('keeps the original error as the cause, message unchanged', () => {
    const original = new TypeError('fetch failed');
    const e = metaNetworkError(original);
    expect(e.cause).toBe(original);
    expect(e.message).toBe('fetch failed');
  });
  it('has no cause entry for a Graph envelope error', () => {
    expect(metaGraphErrorFrom(400, {}, 'x').cause).toBeUndefined();
  });
});

describe('isMetaGraphError', () => {
  it('is true only for MetaGraphError', () => {
    expect(isMetaGraphError(metaNetworkError('x'))).toBe(true);
    expect(isMetaGraphError(new WhatsAppApiError('x', 1))).toBe(false);
    expect(isMetaGraphError(new Error('x'))).toBe(false);
  });
});

describe('isTransientMetaGraphError', () => {
  const graphError = (httpStatus: number, code: number | null) =>
    new MetaGraphError({
      httpStatus,
      code,
      subcode: null,
      type: null,
      message: 'x',
      userTitle: null,
      userMessage: null,
      fbtraceId: null,
    });

  it('is true for a call with no HTTP response (network, timeout)', () => {
    expect(isTransientMetaGraphError(metaNetworkError('reset'))).toBe(true);
  });
  it('is true for a 5xx', () => {
    expect(isTransientMetaGraphError(graphError(500, null))).toBe(true);
    expect(isTransientMetaGraphError(graphError(503, 100))).toBe(true);
  });
  it.each([1, 2, 4, 17, 341, 613, 80007, 130429, 131000])(
    'is true for throttling or temporary code %p',
    (code) => {
      expect(isTransientMetaGraphError(graphError(400, code))).toBe(true);
    },
  );
  it('is false for a plain bad request (code 100)', () => {
    expect(isTransientMetaGraphError(graphError(400, 100))).toBe(false);
    expect(isTransientMetaGraphError(graphError(400, null))).toBe(false);
  });
  it('is false for anything that is not a MetaGraphError', () => {
    expect(isTransientMetaGraphError(new Error('boom'))).toBe(false);
    expect(isTransientMetaGraphError(new WhatsAppApiError('x', 130429))).toBe(
      false,
    );
    expect(isTransientMetaGraphError(undefined)).toBe(false);
  });
});
