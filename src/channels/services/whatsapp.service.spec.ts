import {
  WhatsAppService,
  MAX_TEMPLATE_PAGES,
  WA_ERROR_PIN_MISMATCH,
  TEMPLATE_LIST_FIELDS,
  TEMPLATE_LIST_FIELDS_PHASE1,
  WhatsAppApiError,
} from './whatsapp.service';
import { MetaGraphError } from './meta-graph';

// WhatsApp calls go through global fetch only. Stub undici's fetch too and count
// calls on a plain counter (jest.resetAllMocks in the blocks below would wipe a
// jest.fn's calls before the guard in the top-level afterEach could see them).
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));

const REAL_FETCH = global.fetch;
const V = 'https://graph.facebook.com/v27.0';

beforeEach(() => {
  // The default-version assertions must not depend on the developer's shell.
  delete process.env.WHATSAPP_GRAPH_VERSION;
  mockUndiciCalls.n = 0;
});
afterEach(() => {
  expect(mockUndiciCalls.n).toBe(0);
  delete process.env.WHATSAPP_GRAPH_VERSION;
});

describe('WhatsAppService.sendText', () => {
  const svc = new WhatsAppService();
  afterEach(() => jest.restoreAllMocks());

  it('POSTs a text message and returns the message id', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      json: async () => ({ messages: [{ id: 'wamid.ABC' }] }),
    } as any);

    const res = await svc.sendText('tok', '1010', '15551234567', 'hi');

    expect(res).toEqual({ messageId: 'wamid.ABC' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v27.0/1010/messages');
    expect((init as any).method).toBe('POST');
    expect(JSON.parse((init as any).body)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '15551234567',
      type: 'text',
      text: { body: 'hi', preview_url: false },
    });
    expect((init as any).headers.Authorization).toBe('Bearer tok');
  });

  it('throws with the Graph error message on failure', async () => {
    jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        error: { message: 'Recipient not in allowed list' },
      }),
    } as any);
    await expect(svc.sendText('tok', '1010', '999', 'hi')).rejects.toThrow(
      'Recipient not in allowed list',
    );
  });
});

describe('WhatsAppService.downloadMedia', () => {
  const svc = new WhatsAppService();
  afterEach(() => jest.restoreAllMocks());

  it('resolves the media url then downloads the binary with the bearer', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          url: 'https://lookaside.fbsbx.com/x',
          mime_type: 'image/jpeg',
        }),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      } as any);

    const out = await svc.downloadMedia('tok', 'media123');

    expect(out.contentType).toBe('image/jpeg');
    expect(Buffer.isBuffer(out.buffer)).toBe(true);
    expect(out.buffer.length).toBe(3);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://graph.facebook.com/v27.0/media123',
    );
    expect((fetchMock.mock.calls[0][1] as any).headers.Authorization).toBe(
      'Bearer tok',
    );
    expect(fetchMock.mock.calls[1][0]).toBe('https://lookaside.fbsbx.com/x');
    expect((fetchMock.mock.calls[1][1] as any).headers.Authorization).toBe(
      'Bearer tok',
    );
  });

  it('throws when the media lookup fails', async () => {
    jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: { message: 'media not found' } }),
    } as any);
    await expect(svc.downloadMedia('tok', 'bad')).rejects.toThrow(
      'media not found',
    );
  });
});

describe('WhatsAppService.sendMedia', () => {
  const svc = new WhatsAppService();
  afterEach(() => jest.restoreAllMocks());

  it('sends an image with a caption', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      json: async () => ({ messages: [{ id: 'wamid.IMG' }] }),
    } as any);

    const res = await svc.sendMedia('tok', '1010', '15551234567', {
      type: 'image',
      link: 'https://r2.example/x.jpg',
      caption: 'here you go',
    });

    expect(res).toEqual({ messageId: 'wamid.IMG' });
    expect(JSON.parse((fetchMock.mock.calls[0][1] as any).body)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '15551234567',
      type: 'image',
      image: { link: 'https://r2.example/x.jpg', caption: 'here you go' },
    });
  });

  it('omits caption for audio', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      json: async () => ({ messages: [{ id: 'wamid.AUD' }] }),
    } as any);

    await svc.sendMedia('tok', '1010', '15551234567', {
      type: 'audio',
      link: 'https://r2.example/v.ogg',
      caption: 'ignored',
    });

    expect(JSON.parse((fetchMock.mock.calls[0][1] as any).body)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '15551234567',
      type: 'audio',
      audio: { link: 'https://r2.example/v.ogg' },
    });
  });

  it('flags a voice note so WhatsApp shows the voice bubble', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ messages: [{ id: 'wamid.VN' }] }),
    } as unknown as Response);

    await svc.sendMedia('tok', '1010', '15551234567', {
      type: 'audio',
      link: 'https://r2.example/v.ogg',
      voice: true,
    });

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const sent = JSON.parse(init.body as string) as { audio: unknown };
    expect(sent.audio).toEqual({
      link: 'https://r2.example/v.ogg',
      voice: true,
    });
  });
});

describe('WhatsAppService.subscribeWaba', () => {
  const svc = new WhatsAppService();
  afterEach(() => jest.restoreAllMocks());

  it('POSTs to the WABA subscribed_apps edge', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      json: async () => ({ success: true }),
    } as any);
    await svc.subscribeWaba('tok', '12345');
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://graph.facebook.com/v27.0/12345/subscribed_apps',
    );
    expect((fetchMock.mock.calls[0][1] as any).method).toBe('POST');
    expect((fetchMock.mock.calls[0][1] as any).headers.Authorization).toBe(
      'Bearer tok',
    );
  });

  it('throws on API failure', async () => {
    jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: { message: 'no perms' } }),
    } as any);
    await expect(svc.subscribeWaba('tok', '12345')).rejects.toThrow('no perms');
  });
});

describe('WhatsAppService — Embedded Signup Graph methods', () => {
  let service: WhatsAppService;
  const OLD_ENV = process.env;

  beforeEach(() => {
    service = new WhatsAppService();
    process.env = {
      ...OLD_ENV,
      META_APP_ID: 'app123',
      META_APP_SECRET: 'secret456',
    };
    global.fetch = jest.fn();
  });
  afterEach(() => {
    process.env = OLD_ENV;
    jest.resetAllMocks();
    // Put the real fetch back: a later describe's `jest.spyOn(global, 'fetch')`
    // would otherwise wrap this leftover mock and read its calls.
    global.fetch = REAL_FETCH;
  });

  it('exchangeCodeForBusinessToken hits oauth/access_token with app creds + code', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: 'biz-token', expires_in: 5184000 }),
    });
    const res = await service.exchangeCodeForBusinessToken('the-code');
    expect(res).toEqual({ accessToken: 'biz-token', expiresIn: 5184000 });
    const url = (global.fetch as jest.Mock).mock.calls[0][0] as string;
    expect(url).toContain('/v27.0/oauth/access_token');
    expect(url).toContain('client_id=app123');
    expect(url).toContain('client_secret=secret456');
    expect(url).toContain('code=the-code');
  });

  it('exchangeCodeForBusinessToken returns null expiresIn when Meta omits it (never-expiring config)', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: 'biz-token' }),
    });
    const res = await service.exchangeCodeForBusinessToken('c');
    expect(res).toEqual({ accessToken: 'biz-token', expiresIn: null });
  });

  it('exchangeCodeForBusinessToken throws the Meta error message on failure', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: { message: 'Invalid code' } }),
    });
    await expect(service.exchangeCodeForBusinessToken('bad')).rejects.toThrow(
      'Invalid code',
    );
  });

  it('registerPhoneNumber posts messaging_product + pin', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ success: true }),
    });
    await service.registerPhoneNumber('tok', '111', '123456');
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe(`${V}/111/register`);
    expect(JSON.parse(init.body)).toEqual({
      messaging_product: 'whatsapp',
      pin: '123456',
    });
  });

  it('registerPhoneNumber treats "already registered" as success', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        error: { message: 'Phone number already registered', code: 100 },
      }),
    });
    await expect(
      service.registerPhoneNumber('tok', '111', '123456'),
    ).resolves.toBeUndefined();
  });

  it('registerPhoneNumber throws on a genuine failure', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        error: { message: 'Two-step verification pin mismatch' },
      }),
    });
    await expect(
      service.registerPhoneNumber('tok', '111', '000000'),
    ).rejects.toThrow('Two-step verification pin mismatch');
  });

  it('getWabaPhoneNumbers maps the Graph response', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          { id: '111', display_phone_number: '+1 555', verified_name: 'Acme' },
          { id: '222', display_phone_number: null, verified_name: null },
        ],
      }),
    });
    const res = await service.getWabaPhoneNumbers('tok', 'waba1');
    expect(res).toEqual([
      { id: '111', displayPhoneNumber: '+1 555', verifiedName: 'Acme' },
      { id: '222', displayPhoneNumber: null, verifiedName: null },
    ]);
  });
});

describe('WhatsAppService — Business app coexistence calls', () => {
  const svc = new WhatsAppService();
  afterEach(() => jest.restoreAllMocks());

  it('requestSmbAppData POSTs the sync type and returns the request id', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      json: async () => ({ messaging_product: 'whatsapp', request_id: 'R1' }),
    } as any);

    const res = await svc.requestSmbAppData('tok', '106', 'history');

    expect(res).toEqual({ requestId: 'R1' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${V}/106/smb_app_data`);
    expect((init as any).method).toBe('POST');
    expect((init as any).headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse((init as any).body)).toEqual({
      messaging_product: 'whatsapp',
      sync_type: 'history',
    });
  });

  it('requestSmbAppData sends smb_app_state_sync for the contacts call', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      json: async () => ({ request_id: 'R2' }),
    } as any);

    await svc.requestSmbAppData('tok', '106', 'smb_app_state_sync');

    expect(JSON.parse((fetchMock.mock.calls[0][1] as any).body).sync_type).toBe(
      'smb_app_state_sync',
    );
  });

  it('requestSmbAppData returns a null request id when Meta sends none', async () => {
    jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      json: async () => ({}),
    } as any);
    await expect(
      svc.requestSmbAppData('tok', '106', 'history'),
    ).resolves.toEqual({
      requestId: null,
    });
  });

  it('requestSmbAppData reads a literal JSON null body as no request id', async () => {
    jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      json: async () => null,
    } as any);
    await expect(
      svc.requestSmbAppData('tok', '106', 'history'),
    ).resolves.toEqual({
      requestId: null,
    });
  });

  it('requestSmbAppData throws a typed MetaGraphError carrying the Meta code', async () => {
    jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        error: { code: 100, message: 'Invalid parameter' },
      }),
    } as any);

    const err: unknown = await svc
      .requestSmbAppData('tok', '106', 'history')
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(MetaGraphError);
    expect((err as MetaGraphError).code).toBe(100);
    expect((err as MetaGraphError).httpStatus).toBe(400);
  });

  it('requestSmbAppData caps the call at 60 s and a timeout is a network-class error (httpStatus 0)', async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockRejectedValue(
      Object.assign(new Error('The operation was aborted due to timeout'), {
        name: 'TimeoutError',
      }),
    );

    const err: unknown = await svc
      .requestSmbAppData('tok', '106', 'history')
      .catch((e: unknown) => e);

    expect(timeoutSpy).toHaveBeenCalledWith(60_000);
    expect((fetchMock.mock.calls[0][1] as any).signal).toBeInstanceOf(
      AbortSignal,
    );
    expect(err).toBeInstanceOf(MetaGraphError);
    expect((err as MetaGraphError).httpStatus).toBe(0);
    expect((err as MetaGraphError).type).toBe('NETWORK');
  });

  it('getPhoneNumberPlatformInfo asks for the two fields and maps them', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      json: async () => ({
        id: '106',
        is_on_biz_app: true,
        platform_type: 'CLOUD_API',
      }),
    } as any);

    const res = await svc.getPhoneNumberPlatformInfo('tok', '106');

    expect(res).toEqual({ isOnBizApp: true, platformType: 'CLOUD_API' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain(`${V}/106?`);
    expect(url).toContain('fields=is_on_biz_app,platform_type');
    expect((init as any).headers.Authorization).toBe('Bearer tok');
  });

  it('getPhoneNumberPlatformInfo reads a missing flag as unknown (null), not as off the app', async () => {
    jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      json: async () => ({ id: '106' }),
    } as any);
    await expect(svc.getPhoneNumberPlatformInfo('tok', '106')).resolves.toEqual(
      {
        isOnBizApp: null,
        platformType: null,
      },
    );
  });

  it('getPhoneNumberPlatformInfo reads a non-boolean flag as unknown too', async () => {
    jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      json: async () => ({ id: '106', is_on_biz_app: 'true' }),
    } as any);
    await expect(
      svc.getPhoneNumberPlatformInfo('tok', '106'),
    ).resolves.toMatchObject({ isOnBizApp: null });
  });

  it('getPhoneNumberPlatformInfo keeps an explicit false', async () => {
    jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: true,
      json: async () => ({ id: '106', is_on_biz_app: false }),
    } as any);
    await expect(
      svc.getPhoneNumberPlatformInfo('tok', '106'),
    ).resolves.toMatchObject({ isOnBizApp: false });
  });

  it('getPhoneNumberPlatformInfo throws a typed MetaGraphError on a Graph error', async () => {
    jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        error: { code: 100, message: 'Unsupported get request' },
      }),
    } as any);
    await expect(
      svc.getPhoneNumberPlatformInfo('tok', '106'),
    ).rejects.toMatchObject({
      name: 'MetaGraphError',
      code: 100,
    });
  });

  describe('sendTemplate wa_id', () => {
    it('returns Meta’s canonical wa_id next to the message id', async () => {
      jest.spyOn(global, 'fetch' as any).mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            contacts: [{ input: '+551187654321', wa_id: '5511987654321' }],
            messages: [{ id: 'wamid.A' }],
          }),
      } as any);
      await expect(
        svc.sendTemplate('tok', '106', '551187654321', 'n', 'en'),
      ).resolves.toEqual({ messageId: 'wamid.A', waId: '5511987654321' });
    });

    it('returns waId null when the answer has no contacts', async () => {
      jest.spyOn(global, 'fetch' as any).mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ messages: [{ id: 'wamid.A' }] }),
      } as any);
      await expect(
        svc.sendTemplate('tok', '106', '551187654321', 'n', 'en'),
      ).resolves.toEqual({ messageId: 'wamid.A', waId: null });
    });

    it('returns waId null when the wa_id is not a digit string', async () => {
      jest.spyOn(global, 'fetch' as any).mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            contacts: [{ wa_id: '' }],
            messages: [{ id: 'wamid.A' }],
          }),
      } as any);
      await expect(
        svc.sendTemplate('tok', '106', '551187654321', 'n', 'en'),
      ).resolves.toMatchObject({ waId: null });
    });
  });

  describe('getMessagingHealth', () => {
    const FIELDS = 'quality_rating,whatsapp_business_manager_messaging_limit';

    it('asks for rating and limit and maps both', async () => {
      const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            id: '106',
            quality_rating: 'GREEN',
            whatsapp_business_manager_messaging_limit: 'TIER_2K',
          }),
      } as any);

      await expect(svc.getMessagingHealth('tok', '106')).resolves.toEqual({
        qualityRating: 'GREEN',
        messagingLimit: 'TIER_2K',
        limitFieldSupported: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(`${V}/106?fields=${FIELDS}`);
      expect(
        (init as { headers: Record<string, string> }).headers.Authorization,
      ).toBe('Bearer tok');
    });

    it('retries once for the rating alone on a code-100 error', async () => {
      const fetchMock = jest
        .spyOn(global, 'fetch' as any)
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          json: () =>
            Promise.resolve({
              error: { code: 100, message: 'nonexisting field' },
            }),
        } as any)
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ id: '106', quality_rating: 'YELLOW' }),
        } as any);

      await expect(svc.getMessagingHealth('tok', '106')).resolves.toEqual({
        qualityRating: 'YELLOW',
        messagingLimit: null,
        limitFieldSupported: false,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0][0]).toBe(`${V}/106?fields=${FIELDS}`);
      expect(fetchMock.mock.calls[1][0]).toBe(`${V}/106?fields=quality_rating`);
    });

    it('throws MetaGraphError on a 500 without retrying', async () => {
      const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
        ok: false,
        status: 500,
        json: () => Promise.resolve({ error: { code: 1, message: 'boom' } }),
      } as any);

      const err = await svc
        .getMessagingHealth('tok', '106')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MetaGraphError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('throws when the retry fails too', async () => {
      const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ error: { code: 100, message: 'nope' } }),
      } as any);

      await expect(svc.getMessagingHealth('tok', '106')).rejects.toBeInstanceOf(
        MetaGraphError,
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });
});

describe('WhatsAppService.listMessageTemplates', () => {
  const svc = new WhatsAppService();

  beforeEach(() => {
    // Assign a fresh mock rather than jest.spyOn: an earlier describe block
    // in this file (`Embedded Signup Graph methods`) reassigns `global.fetch`
    // directly and only `jest.resetAllMocks()`s it in its own afterEach —
    // it never restores the original fetch — so spying on top of whatever
    // `global.fetch` currently is would spy on someone else's leftover mock.
    global.fetch = jest.fn();
  });
  afterEach(() => jest.resetAllMocks());

  it('returns all rows from a single page with no paging.next', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          {
            id: 't1',
            name: 'welcome',
            language: 'en',
            category: 'MARKETING',
            status: 'APPROVED',
          },
          {
            id: 't2',
            name: 'otp',
            language: 'en',
            category: 'AUTHENTICATION',
            status: 'APPROVED',
          },
        ],
        paging: {},
      }),
    });

    const res = await svc.listMessageTemplates('tok', 'waba1');

    expect(res.templates).toEqual([
      {
        id: 't1',
        name: 'welcome',
        language: 'en',
        category: 'MARKETING',
        status: 'APPROVED',
      },
      {
        id: 't2',
        name: 'otp',
        language: 'en',
        category: 'AUTHENTICATION',
        status: 'APPROVED',
      },
    ]);
    // Meta sent no summary: both numbers are null, never 0.
    expect(res.summary).toEqual({ count: null, limit: null });
  });

  it('follows paging.next across two pages and returns rows from both', async () => {
    const fetchMock = (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [
            {
              id: 't1',
              name: 'welcome',
              language: 'en',
              category: 'MARKETING',
              status: 'APPROVED',
            },
          ],
          paging: {
            next: 'https://graph.facebook.com/v27.0/waba1/message_templates?after=abc',
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [
            {
              id: 't2',
              name: 'otp',
              language: 'en',
              category: 'AUTHENTICATION',
              status: 'APPROVED',
            },
          ],
          paging: {},
        }),
      });

    const res = await svc.listMessageTemplates('tok', 'waba1');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.templates).toEqual([
      {
        id: 't1',
        name: 'welcome',
        language: 'en',
        category: 'MARKETING',
        status: 'APPROVED',
      },
      {
        id: 't2',
        name: 'otp',
        language: 'en',
        category: 'AUTHENTICATION',
        status: 'APPROVED',
      },
    ]);
  });

  it('throws instead of returning a truncated list when the page cap is hit with more pages remaining', async () => {
    // Every page reports a paging.next cursor, so the cap is always the reason the loop stops.
    const fetchMock = (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [
          {
            id: 'tX',
            name: 'x',
            language: 'en',
            category: 'MARKETING',
            status: 'APPROVED',
          },
        ],
        paging: {
          next: 'https://graph.facebook.com/v27.0/waba1/message_templates?after=next',
        },
      }),
    });

    await expect(svc.listMessageTemplates('tok', 'waba1')).rejects.toThrow(
      /waba1/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(MAX_TEMPLATE_PAGES);

    fetchMock.mockClear();
    await expect(svc.listMessageTemplates('tok', 'waba1')).rejects.toThrow(
      new RegExp(String(MAX_TEMPLATE_PAGES)),
    );
  });

  it('lists with the full field set and the summary', async () => {
    const fetchMock = (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: [{ id: 't1' }],
        paging: {},
        summary: { message_template_count: 10, message_template_limit: 250 },
      }),
    });

    const r = await svc.listMessageTemplates('tok', 'waba1');

    expect(fetchMock.mock.calls[0][0]).toContain(
      `fields=${TEMPLATE_LIST_FIELDS}`,
    );
    expect(fetchMock.mock.calls[0][0]).toContain(
      'summary=total_count,message_template_count,message_template_limit',
    );
    expect(r.summary).toEqual({ count: 10, limit: 250 });
  });

  it('reads the summary from the first page only', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: 't1' }],
          paging: {
            next: 'https://graph.facebook.com/v27.0/waba1/message_templates?after=a',
          },
          summary: { message_template_count: 2, message_template_limit: 250 },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: 't2' }], paging: {} }),
      });

    const r = await svc.listMessageTemplates('tok', 'waba1');

    expect(r.templates).toHaveLength(2);
    expect(r.summary).toEqual({ count: 2, limit: 250 });
  });

  it('omits the summary and honours the field override when asked', async () => {
    const fetchMock = (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: [], paging: {} }),
    });

    await svc.listMessageTemplates('tok', 'waba1', {
      fields: TEMPLATE_LIST_FIELDS_PHASE1,
      withSummary: false,
    });

    expect(fetchMock.mock.calls[0][0]).toBe(
      `${V}/waba1/message_templates?limit=100&fields=${TEMPLATE_LIST_FIELDS_PHASE1}`,
    );
  });

  it('a Graph failure is a MetaGraphError', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        error: {
          message: '(#100) Tried accessing nonexisting field',
          code: 100,
        },
      }),
    });

    const err = await svc.listMessageTemplates('tok', 'waba1').catch((e) => e);

    expect(err).toBeInstanceOf(MetaGraphError);
    expect(err).toMatchObject({ code: 100, httpStatus: 400 });
  });
});

describe('WhatsAppService.getWabaName', () => {
  const svc = new WhatsAppService();

  beforeEach(() => {
    global.fetch = jest.fn();
  });
  afterEach(() => {
    jest.resetAllMocks();
    global.fetch = REAL_FETCH;
  });

  it('reads name', async () => {
    const fetchMock = (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ name: 'Daybreak Coffee', id: 'waba1' }),
    });

    await expect(svc.getWabaName('tok', 'waba1')).resolves.toBe(
      'Daybreak Coffee',
    );
    expect(fetchMock.mock.calls[0][0]).toBe(`${V}/waba1?fields=name`);
  });

  it('is null when Meta returns no name', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: 'waba1' }),
    });

    await expect(svc.getWabaName('tok', 'waba1')).resolves.toBeNull();
  });

  it('a Graph failure is a MetaGraphError', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ error: { message: 'No permission', code: 200 } }),
    });

    const err = await svc.getWabaName('tok', 'waba1').catch((e) => e);

    expect(err).toBeInstanceOf(MetaGraphError);
    expect(err).toMatchObject({ code: 200 });
  });
});

describe('WhatsAppService — Graph version and typed errors', () => {
  const svc = new WhatsAppService();
  let fetchMock: jest.Mock;

  const okJson = (body: unknown) => ({
    ok: true,
    status: 200,
    json: async () => body,
  });
  const failJson = (status: number, body: unknown) => ({
    ok: false,
    status,
    json: async () => body,
  });

  beforeEach(() => {
    fetchMock = jest
      .fn()
      .mockResolvedValue(
        okJson({ success: true, messages: [{ id: 'w' }], data: [] }),
      );
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = REAL_FETCH;
  });

  it.each<[string, (s: WhatsAppService) => Promise<unknown>, string]>([
    [
      'sendText',
      (s) => s.sendText('tok', '1010', '1555', 'hi'),
      `${V}/1010/messages`,
    ],
    [
      'sendMedia',
      (s) =>
        s.sendMedia('tok', '1010', '1555', {
          type: 'image',
          link: 'https://r2/x.jpg',
        }),
      `${V}/1010/messages`,
    ],
    [
      'sendTemplate',
      (s) => s.sendTemplate('tok', '1010', '1555', 'hello_world', 'en_US'),
      `${V}/1010/messages`,
    ],
    [
      'markRead',
      (s) => s.markRead('tok', '1010', 'wamid.1'),
      `${V}/1010/messages`,
    ],
    [
      'subscribeWaba',
      (s) => s.subscribeWaba('tok', '12345'),
      `${V}/12345/subscribed_apps`,
    ],
    [
      'registerPhoneNumber',
      (s) => s.registerPhoneNumber('tok', '111', '123456'),
      `${V}/111/register`,
    ],
    [
      'getWabaPhoneNumbers',
      (s) => s.getWabaPhoneNumbers('tok', 'waba1'),
      `${V}/waba1/phone_numbers?fields=id,display_phone_number,verified_name`,
    ],
    [
      'deleteMessageTemplate',
      (s) => s.deleteMessageTemplate('tok', 'waba1', 'n', '9'),
      `${V}/waba1/message_templates?name=n&hsm_id=9`,
    ],
  ])('%s calls v27.0 by default', async (_name, call, url) => {
    await call(svc);
    expect(fetchMock.mock.calls[0][0]).toBe(url);
  });

  it('downloadMedia resolves the media id on v27.0', async () => {
    fetchMock
      .mockResolvedValueOnce(
        okJson({
          url: 'https://lookaside.fbsbx.com/x',
          mime_type: 'image/png',
        }),
      )
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => 'image/png' },
        arrayBuffer: async () => new Uint8Array([1]).buffer,
      });
    await svc.downloadMedia('tok', 'media1');
    expect(fetchMock.mock.calls[0][0]).toBe(`${V}/media1`);
  });

  it('listMessageTemplates starts on v27.0', async () => {
    await svc.listMessageTemplates('tok', 'waba1');
    expect(fetchMock.mock.calls[0][0]).toBe(
      `${V}/waba1/message_templates?limit=100&fields=${TEMPLATE_LIST_FIELDS}` +
        '&summary=total_count,message_template_count,message_template_limit',
    );
  });

  it('every call follows WHATSAPP_GRAPH_VERSION', async () => {
    process.env.WHATSAPP_GRAPH_VERSION = 'v21.0';
    await svc.sendText('tok', '1010', '1555', 'hi');
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://graph.facebook.com/v21.0/1010/messages',
    );
  });

  it('sendText throws MetaGraphError with the same message as before', async () => {
    fetchMock.mockResolvedValue(
      failJson(400, {
        error: {
          message: 'Recipient not in allowed list',
          code: 131030,
          fbtrace_id: 'T',
        },
      }),
    );
    const err = await svc.sendText('tok', '1010', '999', 'hi').catch((e) => e);
    expect(err).toBeInstanceOf(MetaGraphError);
    expect(err).toMatchObject({
      name: 'MetaGraphError',
      message: 'Recipient not in allowed list',
      code: 131030,
      httpStatus: 400,
      fbtraceId: 'T',
    });
  });

  it('a non-JSON error body keeps the fallback message', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    });
    await expect(
      svc.sendText('tok', '1010', '999', 'hi'),
    ).rejects.toMatchObject({
      message: 'WhatsApp send failed (502)',
      code: null,
    });
  });

  it('a rejected fetch becomes a NETWORK MetaGraphError with the original message', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    await expect(
      svc.sendTemplate('tok', '1010', '1', 'n', 'en'),
    ).rejects.toMatchObject({
      name: 'MetaGraphError',
      type: 'NETWORK',
      httpStatus: 0,
      message: 'fetch failed',
    });
  });

  it('markRead swallows a failed call', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    await expect(
      svc.markRead('tok', '1010', 'wamid.1'),
    ).resolves.toBeUndefined();
  });

  it('subscribeWaba on a 200 with success:false throws MetaGraphError with status 200', async () => {
    fetchMock.mockResolvedValue(okJson({ success: false }));
    await expect(svc.subscribeWaba('tok', '12345')).rejects.toMatchObject({
      name: 'MetaGraphError',
      httpStatus: 200,
      message: 'WABA subscribe failed (200)',
    });
  });

  it('downloadMedia binary failure is a MetaGraphError with the download message', async () => {
    fetchMock
      .mockResolvedValueOnce(okJson({ url: 'https://lookaside.fbsbx.com/x' }))
      .mockResolvedValueOnce({ ok: false, status: 410 });
    await expect(svc.downloadMedia('tok', 'media1')).rejects.toMatchObject({
      name: 'MetaGraphError',
      httpStatus: 410,
      message: 'WhatsApp media download failed (410)',
    });
  });

  it('registerPhoneNumber PIN mismatch is still a WhatsAppApiError with code 133005', async () => {
    fetchMock.mockResolvedValue(
      failJson(400, {
        error: {
          message: 'Two-step verification pin mismatch',
          code: WA_ERROR_PIN_MISMATCH,
        },
      }),
    );
    const err = await svc
      .registerPhoneNumber('tok', '111', '000000')
      .catch((e) => e);
    expect(err).toBeInstanceOf(WhatsAppApiError);
    expect(err).toBeInstanceOf(MetaGraphError);
    expect(err.code).toBe(WA_ERROR_PIN_MISMATCH);
  });

  it('exchangeCodeForBusinessToken with no access_token on a 200 throws MetaGraphError', async () => {
    process.env.META_APP_ID = 'app123';
    process.env.META_APP_SECRET = 'secret456';
    try {
      fetchMock.mockResolvedValue(okJson({}));
      await expect(svc.exchangeCodeForBusinessToken('c')).rejects.toMatchObject(
        {
          name: 'MetaGraphError',
          httpStatus: 200,
          message: 'Code exchange failed (200)',
        },
      );
    } finally {
      delete process.env.META_APP_ID;
      delete process.env.META_APP_SECRET;
    }
  });

  it('debug_token and the code exchange use the resolved version', async () => {
    process.env.META_APP_ID = 'app123';
    process.env.META_APP_SECRET = 'secret456';
    try {
      fetchMock.mockResolvedValue(okJson({ access_token: 'biz', data: {} }));
      await svc.exchangeCodeForBusinessToken('c');
      await svc.getGrantedWabaIds('tok');
      expect(fetchMock.mock.calls[0][0]).toMatch(
        new RegExp(`^${V}/oauth/access_token`),
      );
      expect(fetchMock.mock.calls[1][0]).toMatch(
        new RegExp(`^${V}/debug_token`),
      );
    } finally {
      delete process.env.META_APP_ID;
      delete process.env.META_APP_SECRET;
    }
  });

  it('a missing META_APP_ID is still a plain Error, not MetaGraphError', async () => {
    delete process.env.META_APP_ID;
    delete process.env.META_APP_SECRET;
    const err = await svc.getGrantedWabaIds('tok').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(MetaGraphError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the template page-cap error is a plain Error, not a Graph failure', async () => {
    fetchMock.mockResolvedValue(
      okJson({
        data: [],
        paging: { next: `${V}/waba1/message_templates?after=n` },
      }),
    );
    const err = await svc.listMessageTemplates('tok', 'waba1').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(MetaGraphError);
  });
});

describe('WhatsAppService reply context', () => {
  const svc = new WhatsAppService();
  afterEach(() => jest.restoreAllMocks());

  function stubFetch() {
    return jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ messages: [{ id: 'wamid.NEW' }] }),
    } as unknown as Response);
  }
  const bodyOf = (m: jest.SpyInstance): Record<string, unknown> => {
    const init = (m.mock.calls[0] as unknown[])[1] as RequestInit;
    return JSON.parse(init.body as string) as Record<string, unknown>;
  };

  it('a text reply carries context.message_id', async () => {
    const fetchMock = stubFetch();
    await svc.sendText('tok', '1010', '155', 'hi', 'wamid.PARENT');
    expect(bodyOf(fetchMock).context).toEqual({ message_id: 'wamid.PARENT' });
  });

  it('a media reply carries context.message_id', async () => {
    const fetchMock = stubFetch();
    await svc.sendMedia(
      'tok',
      '1010',
      '155',
      { type: 'image', link: 'https://r2/a.jpg' },
      'wamid.PARENT',
    );
    expect(bodyOf(fetchMock).context).toEqual({ message_id: 'wamid.PARENT' });
  });

  it('without a parent there is no context key', async () => {
    const fetchMock = stubFetch();
    await svc.sendText('tok', '1010', '155', 'hi');
    expect(bodyOf(fetchMock)).not.toHaveProperty('context');
  });
});
