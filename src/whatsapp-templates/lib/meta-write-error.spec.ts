import {
  metaGraphErrorFrom,
  metaNetworkError,
} from '../../channels/services/meta-graph';
import {
  META_SUBCODES,
  MetaNoAnswerError,
  mapMetaWriteError,
} from './meta-write-error';

const CTX = { name: 'weekend_box' };

function graph(
  status: number,
  fields: {
    code?: number;
    subcode?: number;
    message?: string;
    userMsg?: string;
    trace?: string;
  },
) {
  return metaGraphErrorFrom(
    status,
    {
      error: {
        code: fields.code,
        error_subcode: fields.subcode,
        message: fields.message ?? 'raw meta words',
        error_user_msg: fields.userMsg,
        fbtrace_id: fields.trace,
      },
    },
    'fallback',
  );
}

function bodyOf(mapped: ReturnType<typeof mapMetaWriteError>) {
  return mapped.error.getResponse() as {
    statusCode: number;
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

describe('mapMetaWriteError (spec 5.11)', () => {
  it('maps 100 with subcode 2388024 to NAME_TAKEN', () => {
    const mapped = mapMetaWriteError(
      graph(400, { code: 100, subcode: 2388024 }),
      CTX,
    );
    expect(mapped.code).toBe('NAME_TAKEN');
    expect(bodyOf(mapped).message).toBe(
      'weekend_box already exists. Add a language to it instead.',
    );
    expect(mapped.error.getStatus()).toBe(409);
    expect(mapped.lockName).toBe(false);
  });

  it.each([80008, 4, 17, 613])(
    'maps Meta code %i to CREATE_RATE_LIMITED (429)',
    (code) => {
      const mapped = mapMetaWriteError(graph(400, { code }), CTX);
      expect(mapped.code).toBe('CREATE_RATE_LIMITED');
      expect(mapped.error.getStatus()).toBe(429);
      expect(mapped.lockName).toBe(false);
    },
  );

  it('maps 190 to META_TOKEN_INVALID (409)', () => {
    const mapped = mapMetaWriteError(graph(401, { code: 190 }), CTX);
    expect(mapped.code).toBe('META_TOKEN_INVALID');
    expect(mapped.error.getStatus()).toBe(409);
  });

  it.each([200, 10])('maps %i to META_PERMISSION_MISSING (403)', (code) => {
    const mapped = mapMetaWriteError(graph(403, { code }), CTX);
    expect(mapped.code).toBe('META_PERMISSION_MISSING');
    expect(mapped.error.getStatus()).toBe(403);
  });

  describe('META_UNAVAILABLE (503, retryable)', () => {
    const cases: Array<[string, unknown]> = [
      [
        'HTTP 500 with a code that would otherwise be a rejection',
        graph(500, { code: 100 }),
      ],
      ['HTTP 502 with no body fields', graph(502, {})],
      ['Meta code 1', graph(400, { code: 1 })],
      ['Meta code 2', graph(400, { code: 2 })],
      ['a MetaNoAnswerError', new MetaNoAnswerError('timed out')],
      [
        'a dropped connection (metaNetworkError)',
        metaNetworkError(new TypeError('fetch failed')),
      ],
      ['a plain Error', new Error('boom')],
    ];
    it.each(cases)('maps %s', (_label, err) => {
      const mapped = mapMetaWriteError(err, CTX);
      expect(mapped.code).toBe('META_UNAVAILABLE');
      expect(mapped.error.getStatus()).toBe(503);
      expect(bodyOf(mapped).details).toEqual({ retryable: true });
      expect(mapped.lockName).toBe(false);
    });

    it('never leaks a plain Error message into the response', () => {
      const mapped = mapMetaWriteError(new Error('boom'), CTX);
      expect(bodyOf(mapped).message).not.toContain('boom');
      expect(JSON.stringify(bodyOf(mapped))).not.toContain('boom');
    });

    it('confirms the network error is shaped as the brief says', () => {
      const net = metaNetworkError(new TypeError('fetch failed'));
      expect(net.type).toBe('NETWORK');
      expect(net.httpStatus).toBe(0);
    });
  });

  describe('META_REJECTED_REQUEST (422)', () => {
    const rejectedCases: Array<[number, number | undefined]> = [
      [100, undefined],
      [100, 2388099],
      [192, undefined],
      [368, undefined],
      [131009, undefined],
      [200002, undefined],
      [139000, undefined],
    ];
    it.each(rejectedCases)(
      'maps code %i (subcode %s) and shows Meta’s error_user_msg',
      (code, subcode) => {
        const mapped = mapMetaWriteError(
          graph(400, {
            code,
            subcode,
            message: 'Invalid parameter',
            userMsg: 'Body has too many variables',
          }),
          CTX,
        );
        expect(mapped.code).toBe('META_REJECTED_REQUEST');
        expect(mapped.error.getStatus()).toBe(422);
        expect(bodyOf(mapped).message).toBe(
          'Meta didn’t accept this template: Body has too many variables',
        );
        expect(bodyOf(mapped).details).toEqual({
          metaCode: code,
          metaSubcode: subcode ?? null,
          metaMessage: 'Invalid parameter',
        });
        expect(mapped.lockName).toBe(false);
      },
    );

    it('falls back to message when error_user_msg is absent', () => {
      const mapped = mapMetaWriteError(
        graph(400, { code: 100, message: 'Invalid parameter' }),
        CTX,
      );
      expect(bodyOf(mapped).message).toBe(
        'Meta didn’t accept this template: Invalid parameter',
      );
    });

    it('an unknown subcode falls through to code rules', () => {
      // 1234567 matches no subcode rule, so code 100 decides: a rejection.
      const mapped = mapMetaWriteError(
        graph(400, { code: 100, subcode: 1234567, userMsg: 'Nope' }),
        CTX,
      );
      expect(mapped.code).toBe('META_REJECTED_REQUEST');
    });
  });

  describe('subcodes L2 will fill', () => {
    it('maps the NAME_LOCKED subcode to NAME_LOCKED and asks for a lock', () => {
      jest.replaceProperty(META_SUBCODES, 'NAME_LOCKED', 999 as never);
      const mapped = mapMetaWriteError(
        graph(400, { code: 100, subcode: 999 }),
        CTX,
      );
      expect(mapped.code).toBe('NAME_LOCKED');
      expect(mapped.lockName).toBe(true);
      expect(mapped.error.getStatus()).toBe(409);
      expect(bodyOf(mapped).message).toContain('weekend_box');
    });

    it('maps the TEMPLATE_CAP subcode to TEMPLATE_LIMIT_REACHED with the counts', () => {
      jest.replaceProperty(META_SUBCODES, 'TEMPLATE_CAP', 888 as never);
      const mapped = mapMetaWriteError(
        graph(400, { code: 100, subcode: 888 }),
        {
          name: 'weekend_box',
          count: 250,
          limit: 250,
        },
      );
      expect(mapped.code).toBe('TEMPLATE_LIMIT_REACHED');
      expect(bodyOf(mapped).message).toBe(
        'This account has 250 of 250 templates, Meta’s limit. Delete some to add more.',
      );
      expect(mapped.lockName).toBe(false);
    });

    it('leaves no unfilled placeholder when the counts are unknown', () => {
      jest.replaceProperty(META_SUBCODES, 'TEMPLATE_CAP', 888 as never);
      const mapped = mapMetaWriteError(
        graph(400, { code: 100, subcode: 888 }),
        CTX,
      );
      expect(bodyOf(mapped).message).not.toMatch(/\{\w+\}/);
    });

    it('maps the CREATE_RATE subcode to CREATE_RATE_LIMITED', () => {
      jest.replaceProperty(META_SUBCODES, 'CREATE_RATE', 777 as never);
      const mapped = mapMetaWriteError(
        graph(400, { code: 100, subcode: 777 }),
        CTX,
      );
      expect(mapped.code).toBe('CREATE_RATE_LIMITED');
    });

    it('maps the edit-quota subcodes to EDIT_QUOTA_DAY / EDIT_QUOTA_MONTH (429)', () => {
      jest.replaceProperty(META_SUBCODES, 'EDIT_QUOTA_DAY', 666 as never);
      jest.replaceProperty(META_SUBCODES, 'EDIT_QUOTA_MONTH', 555 as never);
      const day = mapMetaWriteError(
        graph(400, { code: 100, subcode: 666 }),
        CTX,
      );
      const month = mapMetaWriteError(
        graph(400, { code: 100, subcode: 555 }),
        CTX,
      );
      expect(day.code).toBe('EDIT_QUOTA_DAY');
      expect(month.code).toBe('EDIT_QUOTA_MONTH');
      expect(day.error.getStatus()).toBe(429);
      expect(month.error.getStatus()).toBe(429);
      expect(bodyOf(day).message).not.toMatch(/\{\w+\}/);
      expect(bodyOf(month).message).not.toMatch(/\{\w+\}/);
    });

    afterEach(() => jest.restoreAllMocks());
  });

  it('keeps lockName false for every mapping while NAME_LOCKED is unknown', () => {
    for (const err of [
      graph(400, { code: 100, subcode: 2388024 }),
      graph(400, { code: 80008 }),
      graph(401, { code: 190 }),
      graph(500, {}),
      graph(400, { code: 100 }),
    ]) {
      expect(mapMetaWriteError(err, CTX).lockName).toBe(false);
    }
  });

  it('carries metaCode, subcode and fbtraceId in log', () => {
    const mapped = mapMetaWriteError(
      graph(400, { code: 100, subcode: 2388024, trace: 'AbC123' }),
      CTX,
    );
    expect(mapped.log).toEqual({
      metaCode: 100,
      subcode: 2388024,
      fbtraceId: 'AbC123',
    });
  });

  it('logs nulls when there is no Graph answer', () => {
    expect(mapMetaWriteError(new MetaNoAnswerError(), CTX).log).toEqual({
      metaCode: null,
      subcode: null,
      fbtraceId: null,
    });
  });
});
