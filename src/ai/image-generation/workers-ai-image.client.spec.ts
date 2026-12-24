import { ConfigService } from '@nestjs/config';

interface FakeInit {
  method: string;
  headers: Record<string, string>;
  body: FormData;
}
const fetchMock = jest.fn<Promise<unknown>, [string, FakeInit]>();
jest.mock('undici', () => ({
  ...jest.requireActual<Record<string, unknown>>('undici'),
  fetch: (url: string, init: FakeInit) => fetchMock(url, init),
}));

import {
  ImageProviderError,
  WorkersAiImageClient,
} from './workers-ai-image.client';

const TOKEN = 'cf-secret-token-123';

function client(env: Record<string, string | undefined>) {
  const config = {
    get: (key: string, fallback?: string) => env[key] ?? fallback,
  } as unknown as ConfigService;
  return new WorkersAiImageClient(config);
}

const configured = () =>
  client({ CLOUDFLARE_AI_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: 'acc-1' });

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  };
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

beforeEach(() => fetchMock.mockReset());

describe('WorkersAiImageClient config', () => {
  it('is configured only with both a token and an account', () => {
    expect(configured().isConfigured()).toBe(true);
    expect(client({ CLOUDFLARE_ACCOUNT_ID: 'acc-1' }).isConfigured()).toBe(
      false,
    );
    expect(client({ CLOUDFLARE_AI_API_TOKEN: TOKEN }).isConfigured()).toBe(
      false,
    );
  });

  it('falls back to the R2 account id', async () => {
    const c = client({
      CLOUDFLARE_AI_API_TOKEN: TOKEN,
      CLOUDFLARE_R2_ACCOUNT_ID: 'r2-acc',
    });
    expect(c.isConfigured()).toBe(true);
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        success: true,
        result: { image: PNG_BYTES.toString('base64') },
      }),
    );
    await c.generate({
      model: 'klein',
      prompt: 'p',
      width: 1024,
      height: 1024,
    });
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.cloudflare.com/client/v4/accounts/r2-acc/ai/run/@cf/black-forest-labs/flux-2-klein-9b',
    );
  });

  it('refuses to call when not configured', async () => {
    await expect(
      client({}).generate({
        model: 'klein',
        prompt: 'p',
        width: 1024,
        height: 1024,
      }),
    ).rejects.toBeInstanceOf(ImageProviderError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('WorkersAiImageClient multipart body', () => {
  it('sends prompt, width, height and each reference as input_image_N', async () => {
    const refs = [Buffer.from('ref-zero'), Buffer.from('ref-one')];
    const form = configured().buildForm({
      model: 'dev',
      prompt: '{"scene":"a cafe"}',
      width: 896,
      height: 1120,
      references: refs,
    });

    expect(form.get('prompt')).toBe('{"scene":"a cafe"}');
    expect(form.get('width')).toBe('896');
    expect(form.get('height')).toBe('1120');
    expect(form.get('steps')).toBe('28');
    const zero = form.get('input_image_0') as Blob;
    const one = form.get('input_image_1') as Blob;
    expect(Buffer.from(await zero.arrayBuffer()).toString()).toBe('ref-zero');
    expect(Buffer.from(await one.arrayBuffer()).toString()).toBe('ref-one');
    expect(zero.type).toBe('image/png');
    expect(form.has('input_image_2')).toBe(false);
  });

  it('sends no steps to klein: Workers AI fixes it at 4', () => {
    const form = configured().buildForm({
      model: 'klein',
      prompt: 'p',
      width: 1024,
      height: 1024,
    });
    expect(form.has('steps')).toBe(false);
    expect(form.has('input_image_0')).toBe(false);
  });

  it('posts multipart to the model, with the bearer token as a header only', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        success: true,
        result: { image: PNG_BYTES.toString('base64') },
      }),
    );
    await configured().generate({
      model: 'dev',
      prompt: 'p',
      width: 1024,
      height: 1024,
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.cloudflare.com/client/v4/accounts/acc-1/ai/run/@cf/black-forest-labs/flux-2-dev',
    );
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
    expect(init.body.get('prompt')).toBe('p');
    expect(String(url)).not.toContain(TOKEN);
  });
});

describe('WorkersAiImageClient answers', () => {
  it('decodes the base64 picture on result.image', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        success: true,
        result: { image: PNG_BYTES.toString('base64') },
      }),
    );
    const bytes = await configured().generate({
      model: 'klein',
      prompt: 'p',
      width: 1024,
      height: 1024,
    });
    expect(bytes.equals(PNG_BYTES)).toBe(true);
  });

  it.each([
    [
      'a safety refusal',
      400,
      {
        success: false,
        errors: [{ code: 3030, message: 'Input prompt contains NSFW content' }],
      },
      'content_policy',
    ],
    [
      'capacity',
      429,
      {
        success: false,
        errors: [{ code: 3040, message: 'Capacity temporarily exceeded' }],
      },
      'busy',
    ],
    [
      'a timeout',
      408,
      { success: false, errors: [{ code: 3007, message: 'Request timeout' }] },
      'timeout',
    ],
    [
      'a bad request',
      400,
      { success: false, errors: [{ code: 3003, message: 'missing body' }] },
      'rejected',
    ],
    ['a server error', 500, null, 'unavailable'],
    [
      'a 200 without an image',
      200,
      { success: true, result: {} },
      'unavailable',
    ],
  ])('maps %s to a clear reason', async (_label, status, body, reason) => {
    fetchMock.mockResolvedValue(jsonResponse(status, body));
    const err = await configured()
      .generate({ model: 'klein', prompt: 'p', width: 1024, height: 1024 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImageProviderError);
    expect((err as ImageProviderError).reason).toBe(reason);
    // The provider's own words are not passed on to the user.
    expect((err as ImageProviderError).message).not.toContain('NSFW');
  });

  it('maps an aborted request to a timeout', async () => {
    fetchMock.mockRejectedValue(
      Object.assign(new Error('aborted'), { name: 'TimeoutError' }),
    );
    const err = await configured()
      .generate({ model: 'klein', prompt: 'p', width: 1024, height: 1024 })
      .catch((e: unknown) => e);
    expect((err as ImageProviderError).reason).toBe('timeout');
  });

  it('never logs the token or the prompt', async () => {
    const c = configured();
    const warn = jest
      .spyOn((c as unknown as { logger: { warn: () => void } }).logger, 'warn')
      .mockImplementation(() => undefined);
    fetchMock.mockResolvedValue(
      jsonResponse(400, {
        success: false,
        errors: [{ code: 1, message: 'x' }],
      }),
    );
    await c
      .generate({
        model: 'klein',
        prompt: 'TOP SECRET PROMPT',
        width: 1024,
        height: 1024,
      })
      .catch(() => undefined);
    const logged = JSON.stringify(warn.mock.calls);
    expect(warn).toHaveBeenCalled();
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain('TOP SECRET PROMPT');
  });
});
