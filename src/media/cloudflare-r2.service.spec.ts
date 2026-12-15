import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import {
  CloudflareR2Service,
  PRESIGN_MAX_SECONDS,
  PRESIGN_MIN_SECONDS,
  presignExpirySeconds,
  safeKeyExtension,
} from './cloudflare-r2.service';

// Fix round 2: the presigned key is built from the client's filename, so its
// extension must never carry a path character into the key.
describe('safeKeyExtension', () => {
  it.each([
    ['clip.MP4', 'video/mp4', '.mp4'],
    ['a.b.webm', 'video/webm', '.webm'],
    ['voice.m4a', 'audio/mp4', '.m4a'],
  ])('keeps a plain extension: %s → %s', (filename, type, expected) => {
    expect(safeKeyExtension(type, filename)).toBe(expected);
  });

  it.each([
    ['x.mp4/../../etc', 'video/mp4', '.mp4'],
    ['x./..', 'video/quicktime', '.mov'],
    ['x.mp4%2F..', 'video/webm', '.webm'],
    ['x.verylongext', 'video/mp4', '.mp4'],
    ['x.mp-4', 'image/png', '.png'],
    ['x.mp4?a=b', 'audio/ogg', '.ogg'],
    ['x.éxe', 'image/gif', '.gif'],
  ])(
    'drops an unsafe extension and maps the mime type: %s',
    (filename, type, expected) => {
      expect(safeKeyExtension(type, filename)).toBe(expected);
    },
  );

  it.each([
    ['application/pdf', '.pdf'],
    ['application/msword', '.doc'],
    ['application/vnd.ms-powerpoint', '.ppt'],
    [
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      '.pptx',
    ],
    [
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '.docx',
    ],
  ])('maps a document type with no usable name: %s', (type, expected) => {
    expect(safeKeyExtension(type, 'x.a/b')).toBe(expected);
  });

  it('is empty when neither the name nor the mime type gives a safe one', () => {
    expect(safeKeyExtension('application/x-unknown', 'x.a/b')).toBe('');
    expect(safeKeyExtension('application/x-unknown')).toBe('');
  });

  it('every result is a dot plus 1–8 lowercase alphanumerics, or empty', () => {
    const samples = ['..', '.', 'a.', '.hidden', 'x.TXT', 'x.a\\b', 'x.a b'];
    for (const name of samples) {
      expect(safeKeyExtension('video/mp4', name)).toMatch(
        /^(\.[a-z0-9]{1,8})?$/,
      );
    }
  });
});

// A LinkedIn Document post's file: the Documents API's five types, 100 MB.
describe('CloudflareR2Service composer-document presign', () => {
  const env: Record<string, string> = {
    CLOUDFLARE_R2_ACCOUNT_ID: 'acct',
    CLOUDFLARE_R2_ACCESS_KEY_ID: 'key',
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'secret',
    CLOUDFLARE_R2_BUCKET: 'bucket',
    CLOUDFLARE_R2_PUBLIC_URL: 'https://pub.r2.dev',
  };
  const service = new CloudflareR2Service({
    get: (name: string, fallback?: string) => env[name] ?? fallback,
  } as unknown as ConfigService);
  const presign = (contentType: string, sizeBytes = 1024, filename?: string) =>
    service.createPresignedUpload({
      workspaceId: 'ws-1',
      userId: 'user-1',
      kind: 'composer-document',
      contentType,
      sizeBytes,
      filename,
    });

  it.each([
    ['application/pdf', 'deck.pdf', '.pdf'],
    ['application/msword', 'brief.doc', '.doc'],
    ['application/vnd.ms-powerpoint', 'deck.ppt', '.ppt'],
    [
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'deck.pptx',
      '.pptx',
    ],
    [
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'brief.docx',
      '.docx',
    ],
  ])('takes %s under composer/documents', async (type, name, ext) => {
    const res = await presign(type, 1024, name);
    expect(res.key).toMatch(
      /^composer\/documents\/ws-1\/user-1\/\d+-[0-9a-f]{24}\.[a-z]+$/,
    );
    expect(res.key.endsWith(ext)).toBe(true);
    expect(res.publicUrl).toBe(`https://pub.r2.dev/${res.key}`);
  });

  it.each(['image/png', 'video/mp4', 'text/plain', 'application/zip', ''])(
    'refuses %s',
    async (type) => {
      await expect(presign(type)).rejects.toBeInstanceOf(BadRequestException);
    },
  );

  it('refuses a file over 100 MB and takes one at exactly 100 MB', async () => {
    const limit = 100 * 1024 * 1024;
    await expect(presign('application/pdf', limit + 1)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(presign('application/pdf', limit)).resolves.toBeDefined();
  });
});

// A workspace logo: PNG or JPEG, 2 MB, keyed under the workspace. No live
// call is made: signing a URL is local, and the SDK never contacts R2 here.
describe('CloudflareR2Service workspace-logo presign', () => {
  const env: Record<string, string> = {
    CLOUDFLARE_R2_ACCOUNT_ID: 'acct',
    CLOUDFLARE_R2_ACCESS_KEY_ID: 'key',
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'secret',
    CLOUDFLARE_R2_BUCKET: 'bucket',
    CLOUDFLARE_R2_PUBLIC_URL: 'https://pub.r2.dev',
  };
  const service = new CloudflareR2Service({
    get: (name: string, fallback?: string) => env[name] ?? fallback,
  } as unknown as ConfigService);
  const presign = (contentType: string, sizeBytes = 1024, filename?: string) =>
    service.createPresignedUpload({
      workspaceId: 'ws-1',
      userId: 'user-1',
      kind: 'workspace-logo',
      contentType,
      sizeBytes,
      filename,
    });

  it.each([
    ['image/png', 'logo.png', '.png'],
    ['image/jpeg', 'logo.jpg', '.jpg'],
  ])('takes %s under workspace-logos/<workspace>', async (type, name, ext) => {
    const res = await presign(type, 1024, name);
    expect(res.key).toMatch(
      /^workspace-logos\/ws-1\/user-1\/\d+-[0-9a-f]{24}\.[a-z]+$/,
    );
    expect(res.key.endsWith(ext)).toBe(true);
    expect(res.publicUrl).toBe(`https://pub.r2.dev/${res.key}`);
  });

  it.each(['image/webp', 'image/gif', 'image/svg+xml', 'image/png;x=1', ''])(
    'refuses %p',
    async (type) => {
      await expect(presign(type)).rejects.toBeInstanceOf(BadRequestException);
    },
  );

  it('refuses a file over 2 MB and takes one at exactly 2 MB', async () => {
    const limit = 2 * 1024 * 1024;
    await expect(presign('image/png', limit + 1)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(presign('image/png', 0)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(presign('image/png', limit)).resolves.toBeDefined();
  });

  describe('isOwnPublicUrl', () => {
    const HEX = 'a'.repeat(24);
    const logo = (ws = 'ws-1', rest = `user-1/1700000000000-${HEX}.png`) =>
      `https://pub.r2.dev/workspace-logos/${ws}/${rest}`;
    const own = (url: string, ws = 'ws-1') =>
      service.isOwnPublicUrl(url, 'workspace-logo', ws);

    it('accepts the URL its own presign returns, for that workspace only', async () => {
      const { publicUrl } = await presign('image/png', 1024, 'l.png');
      expect(own(publicUrl)).toBe(true);
      expect(own(publicUrl, 'ws-2')).toBe(false);
    });

    it('accepts a well-formed key, with or without an extension', () => {
      expect(own(logo())).toBe(true);
      expect(own(logo('ws-1', `user-1/1700000000000-${HEX}`))).toBe(true);
    });

    it("refuses another workspace's logo URL", () => {
      expect(own(logo('ws-2'), 'ws-1')).toBe(false);
      expect(own(logo('ws-1'), 'ws-2')).toBe(false);
    });

    it('refuses to answer without a workspace id', () => {
      expect(service.isOwnPublicUrl(logo(), 'workspace-logo')).toBe(false);
      expect(service.isOwnPublicUrl(logo(), 'workspace-logo', '')).toBe(false);
    });

    it.each([
      [
        'lower-case encoded dots',
        'https://pub.r2.dev/workspace-logos/%2e%2e/avatars/u/1-a.png',
      ],
      [
        'upper-case encoded dots',
        'https://pub.r2.dev/workspace-logos/%2E%2E/avatars/u/1-a.png',
      ],
      [
        'mixed encoded dots',
        'https://pub.r2.dev/workspace-logos/.%2e/inbox/x.png',
      ],
      [
        'an encoded slash',
        `https://pub.r2.dev/workspace-logos/ws-1/user-1%2f1700000000000-${'a'.repeat(24)}.png`,
      ],
      ['literal dots', 'https://pub.r2.dev/workspace-logos/../x.png'],
      ['a query', `${logo()}?x=1`],
      ['a fragment', `${logo()}#x`],
      [
        'a backslash',
        `https://pub.r2.dev/workspace-logos/ws-1/user-1\\1700000000000-${'a'.repeat(24)}.png`,
      ],
      [
        'a foreign origin',
        `https://evil.test/workspace-logos/ws-1/user-1/1700000000000-${'a'.repeat(24)}.png`,
      ],
      [
        'a look-alike origin',
        `https://pub.r2.dev.evil.test/workspace-logos/ws-1/user-1/1700000000000-${'a'.repeat(24)}.png`,
      ],
      [
        'userinfo before the host',
        `https://pub.r2.dev@evil.test/workspace-logos/ws-1/user-1/1700000000000-${'a'.repeat(24)}.png`,
      ],
      [
        'an avatar URL',
        `https://pub.r2.dev/avatars/user-1/1700000000000-${'a'.repeat(24)}.png`,
      ],
      [
        'an extra path segment',
        logo('ws-1', `x/user-1/1700000000000-${HEX}.png`),
      ],
      ['a short random part', logo('ws-1', 'user-1/1700000000000-abc.png')],
      ['an unsafe extension', logo('ws-1', `user-1/1700000000000-${HEX}.p-g`)],
      ['no key at all', 'https://pub.r2.dev/workspace-logos/ws-1/'],
      ['whitespace', ` ${logo()}`],
    ])('refuses %s', (_label, url) => {
      expect(own(url)).toBe(false);
    });
  });

  describe('isOwnPublicUrl for avatars', () => {
    const HEX = 'b'.repeat(24);
    const avatar = (rest = `user-1/1700000000000-${HEX}.png`) =>
      `https://pub.r2.dev/avatars/${rest}`;
    const own = (url: string) => service.isOwnPublicUrl(url, 'avatar');

    it('still accepts an avatar from its own presign and a well-formed key', async () => {
      const res = await service.createPresignedUpload({
        workspaceId: 'user',
        userId: 'user-1',
        kind: 'avatar',
        contentType: 'image/png',
        sizeBytes: 1024,
      });
      expect(own(res.publicUrl)).toBe(true);
      expect(own(avatar())).toBe(true);
    });

    it.each([
      [
        'a logo URL',
        `https://pub.r2.dev/workspace-logos/ws-1/user-1/1700000000000-${'b'.repeat(24)}.png`,
      ],
      ['encoded dots', 'https://pub.r2.dev/avatars/%2e%2e/inbox/x.png'],
      [
        'upper-case encoded dots',
        'https://pub.r2.dev/avatars/%2E%2E/inbox/x.png',
      ],
      ['literal dots', 'https://pub.r2.dev/avatars/../inbox/x.png'],
      ['a query', `${avatar()}?x=1`],
      [
        'a foreign origin',
        `https://evil.test/avatars/user-1/1700000000000-${'b'.repeat(24)}.png`,
      ],
      ['a non-issued name', 'https://pub.r2.dev/avatars/u/1-a.png'],
    ])('refuses %s', (_label, url) => {
      expect(own(url)).toBe(false);
    });
  });
});

// A 42 MB video on a ~1 Mbps uplink needs ~5.5 minutes just to send: the URL
// must outlive that, scaled to the file, while small files keep five minutes.
describe('presignExpirySeconds', () => {
  const MB = 1024 * 1024;

  it('keeps five minutes for small files', () => {
    expect(presignExpirySeconds(0)).toBe(PRESIGN_MIN_SECONDS);
    expect(presignExpirySeconds(1)).toBe(PRESIGN_MIN_SECONDS + 1);
    expect(presignExpirySeconds(-5)).toBe(PRESIGN_MIN_SECONDS);
  });

  it('gives a 42 MB file the time to send it at 128 KiB/s plus five minutes', () => {
    // 42 MB / 128 KiB/s = 336 s of sending.
    expect(presignExpirySeconds(42 * MB)).toBe(336 + 300);
    expect(presignExpirySeconds(42 * MB)).toBeGreaterThan(5 * 60);
  });

  it('grows with the file and caps at 12 hours', () => {
    expect(presignExpirySeconds(100 * MB)).toBeGreaterThan(
      presignExpirySeconds(42 * MB),
    );
    // 4 GB (the composer-video cap) is ~9 hours at 1 Mbps, still under it.
    expect(presignExpirySeconds(4 * 1024 * MB)).toBe(32768 + 300);
    expect(presignExpirySeconds(10 * 1024 * MB)).toBe(PRESIGN_MAX_SECONDS);
  });

  it('is what a composer-video presign reports', async () => {
    const service = new CloudflareR2Service({
      get: (name: string, fallback?: string) =>
        ({
          CLOUDFLARE_R2_ACCOUNT_ID: 'acct',
          CLOUDFLARE_R2_ACCESS_KEY_ID: 'key',
          CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'secret',
          CLOUDFLARE_R2_BUCKET: 'bucket',
        })[name] ?? fallback,
    } as unknown as ConfigService);
    const res = await service.createPresignedUpload({
      workspaceId: 'ws-1',
      userId: 'user-1',
      kind: 'composer-video',
      contentType: 'video/mp4',
      sizeBytes: 42 * MB,
      filename: 'clip.mp4',
    });
    expect(res.expiresIn).toBe(636);
    expect(new URL(res.uploadUrl).searchParams.get('X-Amz-Expires')).toBe(
      '636',
    );
  });
});

// Pictures and video posters: browser → R2 like videos, never Cloudinary.
describe('CloudflareR2Service composer-image and composer-thumbnail', () => {
  const env: Record<string, string> = {
    CLOUDFLARE_R2_ACCOUNT_ID: 'acct',
    CLOUDFLARE_R2_ACCESS_KEY_ID: 'key',
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'secret',
    CLOUDFLARE_R2_BUCKET: 'bucket',
    CLOUDFLARE_R2_PUBLIC_URL: 'https://pub.r2.dev',
  };
  const make = () =>
    new CloudflareR2Service({
      get: (name: string, fallback?: string) => env[name] ?? fallback,
    } as unknown as ConfigService);
  const service = make();
  const presign = (
    kind: 'composer-image' | 'composer-thumbnail',
    contentType: string,
    sizeBytes = 1024,
    filename?: string,
  ) =>
    service.createPresignedUpload({
      workspaceId: 'ws-1',
      userId: 'user-1',
      kind,
      contentType,
      sizeBytes,
      filename,
    });

  it.each([
    ['image/jpeg', 'a.jpg'],
    ['image/png', 'a.png'],
    ['image/gif', 'a.gif'],
    ['image/webp', 'a.webp'],
    ['image/heic', 'a.heic'],
    ['image/heif', 'a.heif'],
    ['image/avif', 'a.avif'],
  ])('a picture %s goes under composer/images/<ws>/', async (type, name) => {
    const res = await presign('composer-image', type, 1024, name);
    expect(res.key).toMatch(
      /^composer\/images\/ws-1\/user-1\/\d+-[0-9a-f]{24}\.[a-z]+$/,
    );
    expect(res.publicUrl).toBe(`https://pub.r2.dev/${res.key}`);
  });

  it.each(['image/svg+xml', 'video/mp4', 'application/pdf', 'text/html', ''])(
    'a picture presign refuses %s',
    async (type) => {
      await expect(presign('composer-image', type)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    },
  );

  it('a picture keeps the 100 MB cap upload/file had', async () => {
    const limit = 100 * 1024 * 1024;
    await expect(
      presign('composer-image', 'image/png', limit + 1),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      presign('composer-image', 'image/png', limit),
    ).resolves.toBeDefined();
  });

  it('a poster goes under composer/thumbs/<ws>/, apart from pictures', async () => {
    const res = await presign('composer-thumbnail', 'image/jpeg', 1024);
    expect(res.key).toMatch(
      /^composer\/thumbs\/ws-1\/user-1\/\d+-[0-9a-f]{24}\.jpg$/,
    );
  });

  it('a poster keeps the 10 MB poster cap', async () => {
    const limit = 10 * 1024 * 1024;
    await expect(
      presign('composer-thumbnail', 'image/jpeg', limit + 1),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a server-side picture upload is keyed under the workspace, user "system"', async () => {
    const r2 = make();
    const send = jest.fn().mockResolvedValue({});
    (r2 as unknown as { client: { send: jest.Mock } }).client.send = send;
    const res = await r2.uploadBuffer({
      kind: 'composer-image',
      workspaceId: 'ws-1',
      buffer: Buffer.from('x'),
      contentType: 'image/png',
    });
    expect(res.key).toMatch(
      /^composer\/images\/ws-1\/system\/\d+-[0-9a-f]{24}\.png$/,
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  describe('getObject', () => {
    const stream = (chunks: Buffer[]) => ({
      async *[Symbol.asyncIterator]() {
        for (const c of chunks) yield c;
      },
    });

    it('returns the bytes of a stored object', async () => {
      const r2 = make();
      (r2 as unknown as { client: { send: jest.Mock } }).client.send = jest
        .fn()
        .mockResolvedValue({
          ContentLength: 6,
          Body: stream([Buffer.from('abc'), Buffer.from('def')]),
        });
      await expect(r2.getObject('composer/images/x', 100)).resolves.toEqual(
        Buffer.from('abcdef'),
      );
    });

    it('refuses an object larger than the cap, by its declared length', async () => {
      const r2 = make();
      (r2 as unknown as { client: { send: jest.Mock } }).client.send = jest
        .fn()
        .mockResolvedValue({ ContentLength: 101, Body: stream([]) });
      await expect(r2.getObject('k', 100)).rejects.toMatchObject({
        status: 413,
      });
    });

    it('stops reading once the bytes pass the cap, whatever was declared', async () => {
      const r2 = make();
      (r2 as unknown as { client: { send: jest.Mock } }).client.send = jest
        .fn()
        .mockResolvedValue({
          Body: stream([Buffer.alloc(60), Buffer.alloc(60)]),
        });
      await expect(r2.getObject('k', 100)).rejects.toMatchObject({
        status: 413,
      });
    });

    it('is null for a missing object', async () => {
      const r2 = make();
      (r2 as unknown as { client: { send: jest.Mock } }).client.send = jest
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('nope'), { name: 'NoSuchKey' }),
        );
      await expect(r2.getObject('k', 100)).resolves.toBeNull();
    });
  });

  describe('getObjectRange', () => {
    it('asks R2 for just the byte range and returns those bytes', async () => {
      const r2 = make();
      const send = jest.fn().mockResolvedValue({
        Body: {
          async *[Symbol.asyncIterator]() {
            yield Buffer.from('head');
          },
        },
      });
      (r2 as unknown as { client: { send: jest.Mock } }).client.send = send;
      await expect(r2.getObjectRange('k', 0, 1023)).resolves.toEqual(
        Buffer.from('head'),
      );
      const input = (
        send.mock.calls[0][0] as { input: Record<string, unknown> }
      ).input;
      expect(input).toMatchObject({
        Bucket: 'bucket',
        Key: 'k',
        Range: 'bytes=0-1023',
      });
    });

    it('never keeps more than the range asked for, whatever R2 sends', async () => {
      const r2 = make();
      (r2 as unknown as { client: { send: jest.Mock } }).client.send = jest
        .fn()
        .mockResolvedValue({
          Body: {
            async *[Symbol.asyncIterator]() {
              yield Buffer.alloc(600);
              yield Buffer.alloc(600);
            },
          },
        });
      const out = await r2.getObjectRange('k', 0, 99);
      expect(out?.length).toBe(100);
    });

    it('is null for a missing object', async () => {
      const r2 = make();
      (r2 as unknown as { client: { send: jest.Mock } }).client.send = jest
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('x'), { name: 'NoSuchKey' }),
        );
      await expect(r2.getObjectRange('k', 0, 9)).resolves.toBeNull();
    });
  });

  it('putObject writes the bytes at exactly the key given', async () => {
    const r2 = make();
    const send = jest.fn().mockResolvedValue({});
    (r2 as unknown as { client: { send: jest.Mock } }).client.send = send;
    const res = await r2.putObject(
      'derived/ig-jpeg/abc.jpg',
      Buffer.from('x'),
      'image/jpeg',
    );
    expect(res).toEqual({
      key: 'derived/ig-jpeg/abc.jpg',
      publicUrl: 'https://pub.r2.dev/derived/ig-jpeg/abc.jpg',
    });
    const input = (send.mock.calls[0][0] as { input: Record<string, unknown> })
      .input;
    expect(input).toMatchObject({
      Bucket: 'bucket',
      Key: 'derived/ig-jpeg/abc.jpg',
      ContentType: 'image/jpeg',
    });
  });
});
