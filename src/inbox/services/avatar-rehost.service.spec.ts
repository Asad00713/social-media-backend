import {
  AVATAR_FAILURE_TTL_SECONDS,
  AVATAR_MAX_BYTES,
  AVATAR_SUCCESS_TTL_SECONDS,
  AvatarRehostService,
  avatarCacheKey,
  avatarObjectKey,
} from './avatar-rehost.service';
import { fetchPublicMedia } from '../../common/net/public-fetch';

jest.mock('../../common/net/public-fetch', () => ({
  fetchPublicMedia: jest.fn(),
}));

const fetchMock = fetchPublicMedia as unknown as jest.Mock;

function imageResponse(
  body: Buffer = Buffer.from([1, 2, 3]),
  contentType = 'image/jpeg',
  status = 200,
): Response {
  return new Response(new Uint8Array(body), {
    status,
    headers: { 'content-type': contentType },
  });
}

function setup(opts: { ready?: boolean; cached?: string | null } = {}) {
  const r2 = {
    isReady: jest.fn(() => opts.ready ?? true),
    putObject: jest.fn((key: string) =>
      Promise.resolve({ key, publicUrl: `https://media.test/${key}` }),
    ),
  };
  const redis = {
    get: jest.fn(() => Promise.resolve(opts.cached ?? null)),
    set: jest.fn(() => Promise.resolve('OK')),
  };
  const service = new AvatarRehostService(r2 as never, redis as never);
  return { service, r2, redis };
}

const INPUT = {
  platform: 'instagram' as const,
  platformUserId: '178414',
  sourceUrl: 'https://scontent.cdninstagram.com/v/t51/p.jpg?oe=abc',
};

describe('AvatarRehostService', () => {
  beforeEach(() => fetchMock.mockReset());

  it('copies the picture to a stable R2 key and returns its public URL', async () => {
    fetchMock.mockResolvedValue(imageResponse());
    const { service, r2, redis } = setup();

    const url = await service.rehost(INPUT);

    expect(r2.putObject).toHaveBeenCalledWith(
      'inbox/avatars/instagram/178414.jpg',
      expect.any(Buffer),
      'image/jpeg',
    );
    // A version of the bytes busts a browser cache when the face changes.
    expect(url).toMatch(
      /^https:\/\/media\.test\/inbox\/avatars\/instagram\/178414\.jpg\?v=[0-9a-f]{12}$/,
    );
    expect(redis.set).toHaveBeenCalledWith(
      'inbox:avatar:instagram:178414',
      url,
      'EX',
      AVATAR_SUCCESS_TTL_SECONDS,
    );
    expect(AVATAR_SUCCESS_TTL_SECONDS).toBe(24 * 60 * 60);
  });

  it('downloads https only, capped at 2 MiB, with a 5 s timeout', async () => {
    fetchMock.mockResolvedValue(imageResponse());
    const { service } = setup();
    // It sits in front of the message upsert on a cache miss: keep it short.
    const timeout = jest.spyOn(AbortSignal, 'timeout');

    await service.rehost(INPUT);

    expect(timeout).toHaveBeenCalledWith(5000);
    timeout.mockRestore();

    expect(fetchMock).toHaveBeenCalledWith(INPUT.sourceUrl, {
      httpsOnly: true,
      maxBytes: AVATAR_MAX_BYTES,
      signal: expect.any(AbortSignal) as unknown,
    });
    expect(AVATAR_MAX_BYTES).toBe(2 * 1024 * 1024);
  });

  it('answers from the cache within a day, without downloading', async () => {
    const { service, r2 } = setup({
      cached: 'https://media.test/inbox/avatars/instagram/178414.jpg?v=1',
    });

    const url = await service.rehost(INPUT);

    expect(url).toBe(
      'https://media.test/inbox/avatars/instagram/178414.jpg?v=1',
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r2.putObject).not.toHaveBeenCalled();
  });

  it('a cached failure answers null for an hour, without downloading', async () => {
    const { service } = setup({ cached: '' });

    await expect(service.rehost(INPUT)).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a body that is not an image, and caches the failure for an hour', async () => {
    fetchMock.mockResolvedValue(
      imageResponse(Buffer.from('<html>'), 'text/html'),
    );
    const { service, r2, redis } = setup();

    await expect(service.rehost(INPUT)).resolves.toBeNull();
    expect(r2.putObject).not.toHaveBeenCalled();
    expect(redis.set).toHaveBeenCalledWith(
      'inbox:avatar:instagram:178414',
      '',
      'EX',
      AVATAR_FAILURE_TTL_SECONDS,
    );
    expect(AVATAR_FAILURE_TTL_SECONDS).toBe(60 * 60);
  });

  it('an expired URL (403) or a thrown download is null, never a throw', async () => {
    const { service } = setup();
    fetchMock.mockResolvedValueOnce(
      imageResponse(Buffer.alloc(1), 'image/jpeg', 403),
    );
    await expect(service.rehost(INPUT)).resolves.toBeNull();

    fetchMock.mockRejectedValueOnce(new Error('socket hang up'));
    await expect(service.rehost(INPUT)).resolves.toBeNull();
  });

  it('an upload failure is null, never a throw', async () => {
    fetchMock.mockResolvedValue(imageResponse());
    const { service, r2 } = setup();
    r2.putObject.mockRejectedValueOnce(new Error('R2 down'));

    await expect(service.rehost(INPUT)).resolves.toBeNull();
  });

  it('a Redis outage still rehosts', async () => {
    fetchMock.mockResolvedValue(imageResponse());
    const { service, redis } = setup();
    redis.get.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    redis.set.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    await expect(service.rehost(INPUT)).resolves.toMatch(
      /^https:\/\/media\.test\/inbox\/avatars\/instagram\/178414\.jpg\?v=/,
    );
  });

  it('does nothing without R2, a source URL or a usable user id', async () => {
    await expect(
      setup({ ready: false }).service.rehost(INPUT),
    ).resolves.toBeNull();
    await expect(
      setup().service.rehost({ ...INPUT, sourceUrl: null }),
    ).resolves.toBeNull();
    await expect(
      setup().service.rehost({ ...INPUT, platformUserId: '../..' }),
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keys keep only safe characters', () => {
    expect(avatarObjectKey('facebook', '12_ab-C')).toBe(
      'inbox/avatars/facebook/12_ab-C.jpg',
    );
    expect(avatarObjectKey('facebook', 'a/../b')).toBe(
      'inbox/avatars/facebook/ab.jpg',
    );
    expect(avatarCacheKey('facebook', '12')).toBe('inbox:avatar:facebook:12');
  });
});
