import { createHash } from 'crypto';
import sharp from 'sharp';
import { fetchPublicMedia } from '../common/net/public-fetch';
import type { CloudflareR2Service } from './cloudflare-r2.service';
import {
  INSTAGRAM_JPEG_PREFIX,
  InstagramJpegService,
} from './instagram-jpeg.service';

jest.mock('../common/net/public-fetch', () => {
  const actual = jest.requireActual<
    typeof import('../common/net/public-fetch')
  >('../common/net/public-fetch');
  return { ...actual, fetchPublicMedia: jest.fn() };
});
const mockedFetch = fetchPublicMedia as unknown as jest.Mock;

const R2_BASE = 'https://pub.r2.dev';

function picture(format: 'png' | 'jpeg' | 'webp', alpha = false) {
  return sharp({
    create: {
      width: 60,
      height: 40,
      channels: alpha ? 4 : 3,
      background: alpha ? { r: 0, g: 0, b: 0, alpha: 0 } : '#357',
    },
  })
    .toFormat(format)
    .toBuffer();
}

function answer(body: Buffer): Response {
  return new Response(new Uint8Array(body), { status: 200 });
}

function make() {
  const stored = new Map<string, Buffer>();
  const r2 = {
    verifyObject: jest.fn((key: string) =>
      Promise.resolve({ exists: stored.has(key) }),
    ),
    putObject: jest.fn((key: string, buffer: Buffer) => {
      stored.set(key, buffer);
      return Promise.resolve({ key, publicUrl: `${R2_BASE}/${key}` });
    }),
    publicUrlOf: jest.fn((key: string) => `${R2_BASE}/${key}`),
  };
  const service = new InstagramJpegService(
    r2 as unknown as CloudflareR2Service,
  );
  return { service, r2, stored };
}

beforeEach(() => mockedFetch.mockReset());

describe('InstagramJpegService.ensureJpeg', () => {
  it('sends a JPEG as it is, storing nothing', async () => {
    const { service, r2 } = make();
    const jpeg = await picture('jpeg');
    mockedFetch.mockImplementation(() => Promise.resolve(answer(jpeg)));
    const url = 'https://pub.r2.dev/composer/images/ws/u/1-a.jpg';
    await expect(service.ensureJpeg(url)).resolves.toBe(url);
    expect(r2.putObject).not.toHaveBeenCalled();
  });

  it.each(['png', 'webp'] as const)(
    'turns a %s into a JPEG on R2 and sends that URL',
    async (format) => {
      const { service, r2, stored } = make();
      const bytes = await picture(format);
      mockedFetch.mockImplementation(() => Promise.resolve(answer(bytes)));
      const url = `https://res.cloudinary.com/acme/image/upload/v1/library/ws/a.${format}`;
      const out = await service.ensureJpeg(url);
      expect(out).toMatch(
        new RegExp(`^${R2_BASE}/${INSTAGRAM_JPEG_PREFIX}/[0-9a-f]{64}\\.jpg$`),
      );
      expect(r2.putObject).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Buffer),
        'image/jpeg',
      );
      const jpeg = [...stored.values()][0];
      const meta = await sharp(jpeg).metadata();
      expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 60, 40]);
    },
  );

  it('works for a JPEG-named file whose bytes are a PNG (the bytes decide)', async () => {
    const { service, r2 } = make();
    const bytes = await picture('png');
    mockedFetch.mockImplementation(() => Promise.resolve(answer(bytes)));
    const out = await service.ensureJpeg(`${R2_BASE}/composer/images/a.jpg`);
    expect(out).not.toBe(`${R2_BASE}/composer/images/a.jpg`);
    expect(r2.putObject).toHaveBeenCalledTimes(1);
  });

  it('the key is derived from the source URL, so a retry reuses the JPEG', async () => {
    const { service, r2 } = make();
    const bytes = await picture('png');
    mockedFetch.mockImplementation(() => Promise.resolve(answer(bytes)));
    const url = `${R2_BASE}/composer/images/ws/u/1-b.png`;
    const first = await service.ensureJpeg(url);
    const second = await service.ensureJpeg(url);
    expect(second).toBe(first);
    expect(r2.putObject).toHaveBeenCalledTimes(1);
    const hash = createHash('sha256').update(url).digest('hex');
    expect(first).toBe(`${R2_BASE}/${INSTAGRAM_JPEG_PREFIX}/${hash}.jpg`);
  });

  it('two different pictures never share a JPEG', async () => {
    const { service } = make();
    const bytes = await picture('png');
    mockedFetch.mockImplementation(() => Promise.resolve(answer(bytes)));
    const a = await service.ensureJpeg(`${R2_BASE}/composer/images/a.png`);
    const b = await service.ensureJpeg(`${R2_BASE}/composer/images/b.png`);
    expect(a).not.toBe(b);
  });

  it('downloads through the SSRF-guarded fetch with a byte cap', async () => {
    const { service } = make();
    const bytes = await picture('png');
    mockedFetch.mockImplementation(() => Promise.resolve(answer(bytes)));
    await service.ensureJpeg('https://cdn.example.com/a.png');
    for (const call of mockedFetch.mock.calls as [
      string,
      { maxBytes?: number },
    ][]) {
      expect(call[0]).toBe('https://cdn.example.com/a.png');
      expect(call[1].maxBytes).toBeGreaterThan(0);
    }
  });

  it('converts at most two pictures at once: a carousel burst queues', async () => {
    const { service } = make();
    const png = await picture('png');
    const releases: (() => void)[] = [];
    let fullDownloads = 0;
    mockedFetch.mockImplementation(
      (_url: string, init: { headers?: Record<string, string> }) => {
        // The first-bytes read (a Range request) is small and not held.
        if (init.headers?.Range) return Promise.resolve(answer(png));
        fullDownloads += 1;
        return new Promise<Response>((resolve) =>
          releases.push(() => resolve(answer(png))),
        );
      },
    );
    const runs = [1, 2, 3, 4].map((n) =>
      service.ensureJpeg(`https://cdn.example.com/${n}.png`),
    );
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(fullDownloads).toBe(2);
    // Release each download as it is asked for, until all four have run
    // (a slot frees only once sharp has finished with the picture before).
    for (let released = 0; released < 4; ) {
      const next = releases.shift();
      if (next) {
        next();
        released += 1;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    await Promise.all(runs);
    expect(fullDownloads).toBe(4);
  });

  it('fails the publish with a reason when the picture cannot be read', async () => {
    const { service, r2 } = make();
    mockedFetch.mockResolvedValue(new Response('gone', { status: 404 }));
    await expect(
      service.ensureJpeg('https://cdn.example.com/a.png'),
    ).rejects.toThrow(/Instagram/);
    expect(r2.putObject).not.toHaveBeenCalled();
  });

  it('fails the publish when the bytes are not a picture', async () => {
    const { service, r2 } = make();
    mockedFetch.mockImplementation(() =>
      Promise.resolve(answer(Buffer.from('<svg xmlns="x"/>'))),
    );
    await expect(
      service.ensureJpeg('https://cdn.example.com/a.png'),
    ).rejects.toThrow(/Instagram/);
    expect(r2.putObject).not.toHaveBeenCalled();
  });
});
