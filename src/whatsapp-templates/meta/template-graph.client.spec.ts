// No real request may leave a test: both fetches are stubbed.
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: jest.fn(() =>
    Promise.reject(new Error('undici fetch is stubbed in this spec')),
  ),
}));

import { MetaGraphError } from '../../channels/services/meta-graph';
import { MetaNoAnswerError } from '../lib/meta-write-error';
import { TemplateGraphClient } from './template-graph.client';

const BASE = 'https://graph.facebook.com/v27.0';

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('TemplateGraphClient', () => {
  let fetchSpy: jest.SpyInstance;
  let client: TemplateGraphClient;
  const saved = {
    version: process.env.WHATSAPP_GRAPH_VERSION,
    appId: process.env.META_APP_ID,
    appSecret: process.env.META_APP_SECRET,
  };

  const lastCall = () => {
    const [url, init] = fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1] as [
      string,
      RequestInit,
    ];
    return {
      url,
      init,
      headers: (init.headers ?? {}) as Record<string, string>,
    };
  };

  beforeEach(() => {
    delete process.env.WHATSAPP_GRAPH_VERSION;
    fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementation(() => Promise.resolve(reply({})));
    client = new TemplateGraphClient();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    const restore = (k: string, v: string | undefined) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    };
    restore('WHATSAPP_GRAPH_VERSION', saved.version);
    restore('META_APP_ID', saved.appId);
    restore('META_APP_SECRET', saved.appSecret);
  });

  describe('createTemplate', () => {
    const body = {
      name: 'weekend_box',
      language: 'en_US',
      category: 'MARKETING' as const,
      parameter_format: 'POSITIONAL' as const,
      components: [{ type: 'BODY', text: 'Hi' }],
    };

    it('POSTs JSON to the WABA message_templates edge with a bearer token', async () => {
      fetchSpy.mockResolvedValueOnce(
        reply({
          id: 546151681022936,
          status: 'PENDING',
          category: 'MARKETING',
        }),
      );
      const out = await client.createTemplate('tok', '1234', body);
      const { url, init, headers } = lastCall();
      expect(url).toBe(`${BASE}/1234/message_templates`);
      expect(init.method).toBe('POST');
      expect(headers.Authorization).toBe('Bearer tok');
      expect(headers['Content-Type']).toBe('application/json');
      expect(JSON.parse(init.body as string)).toEqual(body);
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(out).toEqual({
        id: '546151681022936',
        status: 'PENDING',
        category: 'MARKETING',
      });
    });

    it('reads the Graph version on every call', async () => {
      // A fresh Response per call: a body can be read only once.
      fetchSpy.mockImplementation(() =>
        Promise.resolve(
          reply({ id: '1', status: 'PENDING', category: 'UTILITY' }),
        ),
      );
      await client.createTemplate('tok', '1234', body);
      expect(lastCall().url.startsWith(`${BASE}/`)).toBe(true);
      process.env.WHATSAPP_GRAPH_VERSION = 'v21.0';
      await client.createTemplate('tok', '1234', body);
      expect(lastCall().url).toBe(
        'https://graph.facebook.com/v21.0/1234/message_templates',
      );
    });

    it('rejects a 400 with a MetaGraphError that carries the subcode', async () => {
      fetchSpy.mockResolvedValueOnce(
        reply(
          { error: { code: 100, error_subcode: 2388024, message: 'dup' } },
          400,
        ),
      );
      const err = await client
        .createTemplate('tok', '1234', body)
        .catch((e) => e);
      expect(err).toBeInstanceOf(MetaGraphError);
      expect((err as MetaGraphError).subcode).toBe(2388024);
      expect((err as MetaGraphError).httpStatus).toBe(400);
    });

    it('falls back to a descriptive message when the error body is empty', async () => {
      fetchSpy.mockResolvedValueOnce(new Response('not json', { status: 502 }));
      const err = (await client
        .createTemplate('tok', '1234', body)
        .catch((e) => e)) as MetaGraphError;
      expect(err).toBeInstanceOf(MetaGraphError);
      expect(err.httpStatus).toBe(502);
      expect(err.message).toBe('Template create failed (502)');
    });

    it('rejects with MetaNoAnswerError when the call times out', async () => {
      fetchSpy.mockRejectedValueOnce(
        new DOMException('timed out', 'TimeoutError'),
      );
      await expect(
        client.createTemplate('tok', '1234', body),
      ).rejects.toBeInstanceOf(MetaNoAnswerError);
    });

    it('rejects with MetaNoAnswerError when the connection drops', async () => {
      fetchSpy.mockRejectedValueOnce(new TypeError('fetch failed'));
      await expect(
        client.createTemplate('tok', '1234', body),
      ).rejects.toBeInstanceOf(MetaNoAnswerError);
    });

    it('rejects with MetaNoAnswerError, never a refusal, when a 2xx body read is cut off', async () => {
      // The timeout covers the body read too: Meta has created the template,
      // so this must not become a 422 that sends the row back to DRAFT.
      const cutOff = {
        ok: true,
        status: 200,
        json: () =>
          Promise.reject(
            new DOMException('The operation timed out.', 'TimeoutError'),
          ),
      } as unknown as Response;
      fetchSpy.mockResolvedValueOnce(cutOff);
      const err: unknown = await client
        .createTemplate('tok', '1234', body)
        .catch((e) => e);
      expect(err).toBeInstanceOf(MetaNoAnswerError);
      expect(err).not.toBeInstanceOf(MetaGraphError);
    });

    it('rejects with MetaNoAnswerError when the signal aborted by the time the 2xx body was read', async () => {
      jest
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValueOnce(
          AbortSignal.abort(new DOMException('timed out', 'TimeoutError')),
        );
      fetchSpy.mockResolvedValueOnce(reply({}));
      await expect(
        client.createTemplate('tok', '1234', body),
      ).rejects.toBeInstanceOf(MetaNoAnswerError);
    });
  });

  it('createFromLibrary POSTs the library body to the same endpoint', async () => {
    fetchSpy.mockResolvedValueOnce(
      reply({ id: '77', status: 'APPROVED', category: 'UTILITY' }),
    );
    const body = {
      name: 'account_ready',
      language: 'en_US',
      category: 'UTILITY',
      library_template_name: 'account_creation_confirmation',
      library_template_button_inputs: [
        { type: 'URL', url: { base_url: 'https://x.test' } },
      ],
    };
    const out = await client.createFromLibrary('tok', '1234', body);
    const { url, init, headers } = lastCall();
    expect(url).toBe(`${BASE}/1234/message_templates`);
    expect(init.method).toBe('POST');
    expect(headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body as string)).toEqual(body);
    expect(out).toEqual({ id: '77', status: 'APPROVED', category: 'UTILITY' });
  });

  it('editTemplate POSTs components to the template id', async () => {
    fetchSpy.mockResolvedValueOnce(reply({ success: true }));
    const body = {
      components: [{ type: 'BODY', text: 'Hello' }],
      parameter_format: 'POSITIONAL',
      message_send_ttl_seconds: 86400,
    };
    await expect(
      client.editTemplate('tok', '555', body),
    ).resolves.toBeUndefined();
    const { url, init, headers } = lastCall();
    expect(url).toBe(`${BASE}/555`);
    expect(init.method).toBe('POST');
    expect(headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body as string)).toEqual(body);
  });

  it('editTemplate surfaces a refusal as a MetaGraphError', async () => {
    fetchSpy.mockResolvedValueOnce(
      reply({ error: { code: 100, message: 'no' } }, 400),
    );
    await expect(
      client.editTemplate('tok', '555', { components: [] }),
    ).rejects.toBeInstanceOf(MetaGraphError);
  });

  it('getTemplate GETs the requested fields and normalises ids to strings', async () => {
    fetchSpy.mockResolvedValueOnce(
      reply({
        id: 555,
        name: 'weekend_box',
        language: 'en_US',
        status: 'APPROVED',
        category: 'MARKETING',
        parameter_format: 'POSITIONAL',
        message_send_ttl_seconds: 3600,
        components: [{ type: 'BODY' }],
      }),
    );
    const out = await client.getTemplate('tok', '555');
    const { url, init, headers } = lastCall();
    expect(url).toBe(
      `${BASE}/555?fields=${encodeURIComponent('id,name,language,status,category,parameter_format,message_send_ttl_seconds,components')}`,
    );
    expect(init.method ?? 'GET').toBe('GET');
    expect(headers.Authorization).toBe('Bearer tok');
    expect(out).toEqual({
      id: '555',
      name: 'weekend_box',
      language: 'en_US',
      status: 'APPROVED',
      category: 'MARKETING',
      parameter_format: 'POSITIONAL',
      message_send_ttl_seconds: 3600,
      components: [{ type: 'BODY' }],
    });
  });

  it('getTemplate leaves message_send_ttl_seconds out when Meta sends none', async () => {
    fetchSpy.mockResolvedValueOnce(
      reply({
        id: '556',
        name: 'promo',
        language: 'en_US',
        status: 'APPROVED',
        category: 'MARKETING',
        components: [],
      }),
    );
    const out = await client.getTemplate('tok', '556');
    expect(out).not.toHaveProperty('message_send_ttl_seconds');
  });

  it('editTemplate: a 2xx with { success: false } is a refusal (MetaGraphError, HTTP 200), never a success', async () => {
    fetchSpy.mockResolvedValueOnce(reply({ success: false }));
    const err = (await client
      .editTemplate('tok', '555', { components: [] })
      .catch((e: unknown) => e)) as MetaGraphError;
    expect(err).toBeInstanceOf(MetaGraphError);
    expect(err.httpStatus).toBe(200);
    expect(err.code).toBeNull();
  });

  describe('deleteTemplate', () => {
    it('DELETEs one language by name and hsm_id, with a bearer token', async () => {
      fetchSpy.mockResolvedValueOnce(reply({ success: true }));
      await client.deleteTemplate('tok', '1234', 'weekend_box', '1');
      const { url, init, headers } = lastCall();
      expect(url).toBe(
        `${BASE}/1234/message_templates?name=weekend_box&hsm_id=1`,
      );
      expect(init.method).toBe('DELETE');
      expect(headers.Authorization).toBe('Bearer tok');
    });

    it('a 2xx with { success: false } is a refusal (MetaGraphError, HTTP 200)', async () => {
      fetchSpy.mockResolvedValueOnce(reply({ success: false }));
      const err = (await client
        .deleteTemplate('tok', '1234', 'weekend_box', '1')
        .catch((e: unknown) => e)) as MetaGraphError;
      expect(err).toBeInstanceOf(MetaGraphError);
      expect(err.httpStatus).toBe(200);
    });

    it('an empty hsm_id throws before any request (never a name-only delete)', async () => {
      await expect(
        client.deleteTemplate('tok', '1234', 'weekend_box', ''),
      ).rejects.toThrow(/hsm_id/);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('adds hsm_id when given and encodes the name', async () => {
      fetchSpy.mockResolvedValueOnce(reply({ success: true }));
      await client.deleteTemplate('tok', '1234', 'a b', '999');
      expect(lastCall().url).toBe(
        `${BASE}/1234/message_templates?name=a%20b&hsm_id=999`,
      );
    });
  });

  describe('getTokenAppId', () => {
    it('reads app_id off debug_token as a string, using the app credentials', async () => {
      process.env.META_APP_ID = '111';
      process.env.META_APP_SECRET = 'sec';
      fetchSpy.mockResolvedValueOnce(
        reply({ data: { app_id: 1498206521956735 } }),
      );
      await expect(client.getTokenAppId('tok')).resolves.toBe(
        '1498206521956735',
      );
      expect(lastCall().url).toBe(
        `${BASE}/debug_token?input_token=tok&access_token=${encodeURIComponent('111|sec')}`,
      );
    });

    it('throws when the app credentials are not configured', async () => {
      delete process.env.META_APP_ID;
      delete process.env.META_APP_SECRET;
      await expect(client.getTokenAppId('tok')).rejects.toThrow(
        'META_APP_ID / META_APP_SECRET are not configured',
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  it('createUploadSession POSTs the file facts and the token as query parameters', async () => {
    fetchSpy.mockResolvedValueOnce(reply({ id: 'upload:MTphdHRhY2g' }));
    const id = await client.createUploadSession('tok', '1498', {
      name: 'box photo.png',
      length: 2048,
      type: 'image/png',
    });
    const { url, init } = lastCall();
    expect(url).toBe(
      `${BASE}/1498/uploads?file_name=box%20photo.png&file_length=2048&file_type=image%2Fpng&access_token=tok`,
    );
    expect(init.method).toBe('POST');
    expect(id).toBe('upload:MTphdHRhY2g');
  });

  it('uploadBytes sends the bytes with OAuth auth and file_offset 0, and returns the handle', async () => {
    fetchSpy.mockResolvedValueOnce(reply({ h: '4::aW1hZ2U' }));
    const bytes = Buffer.from([1, 2, 3, 4]);
    const handle = await client.uploadBytes('tok', 'upload:MTphdHRhY2g', bytes);
    const { url, init, headers } = lastCall();
    expect(url).toBe(`${BASE}/upload:MTphdHRhY2g`);
    expect(init.method).toBe('POST');
    expect(headers.Authorization).toBe('OAuth tok');
    expect(headers.file_offset).toBe('0');
    expect(init.body).toBe(bytes);
    expect(handle).toBe('4::aW1hZ2U');
  });

  it('uploadBytes rejects with MetaNoAnswerError on a timeout', async () => {
    fetchSpy.mockRejectedValueOnce(
      new DOMException('timed out', 'TimeoutError'),
    );
    await expect(
      client.uploadBytes('tok', 'upload:x', Buffer.from('a')),
    ).rejects.toBeInstanceOf(MetaNoAnswerError);
  });

  it('listProductCatalogs maps id and name', async () => {
    fetchSpy.mockResolvedValueOnce(reply({ data: [{ id: 9, name: 'Shop' }] }));
    await expect(client.listProductCatalogs('tok', '1234')).resolves.toEqual([
      { id: '9', name: 'Shop' },
    ]);
    const { url, headers } = lastCall();
    expect(url.startsWith(`${BASE}/1234/product_catalogs?`)).toBe(true);
    expect(headers.Authorization).toBe('Bearer tok');
  });

  it('listProductCatalogs returns [] when Meta sends no data', async () => {
    fetchSpy.mockResolvedValueOnce(reply({}));
    await expect(client.listProductCatalogs('tok', '1234')).resolves.toEqual(
      [],
    );
  });

  it('listFlows maps id, name, status and categories', async () => {
    fetchSpy.mockResolvedValueOnce(
      reply({
        data: [
          {
            id: 1,
            name: 'Table booking',
            status: 'PUBLISHED',
            categories: ['APPOINTMENT_BOOKING'],
          },
          { id: 2, name: 'Draft flow', status: 'DRAFT' },
        ],
      }),
    );
    await expect(client.listFlows('tok', '1234')).resolves.toEqual([
      {
        id: '1',
        name: 'Table booking',
        status: 'PUBLISHED',
        categories: ['APPOINTMENT_BOOKING'],
      },
      { id: '2', name: 'Draft flow', status: 'DRAFT', categories: [] },
    ]);
    expect(lastCall().url.startsWith(`${BASE}/1234/flows?`)).toBe(true);
  });

  describe('getPhoneCallingStatus', () => {
    it.each([
      [{ calling: { status: 'ENABLED' } }, 'ENABLED'],
      [{ calling: { status: 'DISABLED' } }, 'DISABLED'],
      [{}, null],
      [{ calling: {} }, null],
      [{ calling: { status: 'SOMETHING_NEW' } }, null],
    ])('reads %j as %s', async (body, expected) => {
      fetchSpy.mockResolvedValueOnce(reply(body));
      await expect(client.getPhoneCallingStatus('tok', '777')).resolves.toBe(
        expected,
      );
      expect(lastCall().url).toBe(`${BASE}/777/settings`);
    });
  });

  describe('listLibrary', () => {
    it('forwards the given params and reads the cursor and total', async () => {
      fetchSpy.mockResolvedValueOnce(
        reply({
          data: [{ name: 'address_update' }],
          paging: { cursors: { after: 'abc' } },
          summary: { total_count: 160 },
        }),
      );
      const out = await client.listLibrary('tok', {
        search: 'order status',
        topic: 'ORDER_MANAGEMENT',
        language: 'en_US',
        after: 'prev',
        limit: 25,
      });
      expect(lastCall().url).toBe(
        `${BASE}/message_template_library?search=order%20status&topic=ORDER_MANAGEMENT&language=en_US&after=prev&limit=25`,
      );
      expect(lastCall().headers.Authorization).toBe('Bearer tok');
      expect(out).toEqual({
        data: [{ name: 'address_update' }],
        after: 'abc',
        total: 160,
      });
    });

    it('omits absent params and returns null cursor and total when Meta sends none', async () => {
      fetchSpy.mockResolvedValueOnce(reply({ data: [] }));
      const out = await client.listLibrary('tok', { limit: 10 });
      expect(lastCall().url).toBe(`${BASE}/message_template_library?limit=10`);
      expect(out).toEqual({ data: [], after: null, total: null });
    });
  });

  it('never reaches undici', async () => {
    const undici = jest.requireMock<{ fetch: jest.Mock }>('undici');
    await client.getPhoneCallingStatus('tok', '1');
    expect(undici.fetch).not.toHaveBeenCalled();
  });
});
