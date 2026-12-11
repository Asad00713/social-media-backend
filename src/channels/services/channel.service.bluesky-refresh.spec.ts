/* eslint-disable @typescript-eslint/require-await -- service doubles */
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

let channelRow: Record<string, unknown>;
const writes: Array<Record<string, unknown>> = [];

const mockDb = {
  select: jest.fn(() => ({
    from: () => ({ where: () => ({ limit: async () => [channelRow] }) }),
  })),
  update: jest.fn(() => ({
    set: (values: Record<string, unknown>) => {
      writes.push(values);
      return { where: async () => undefined };
    },
  })),
};

jest.mock('../../drizzle/db', () => ({ db: mockDb }));

import { Logger } from '@nestjs/common';
import { decrypt, encrypt } from '../../common/utils/encryption.util';
import { ChannelService } from './channel.service';

/**
 * Bluesky's accessJwt lives ~2 hours. Freshness used to be judged from
 * `updatedAt`, but the inbox poll rewrites `updatedAt` every 30 seconds, so
 * the refresh never fired and the token died. The JWT's own `exp` is the
 * only clock that means "this token".
 */

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

function jwt(payload: Record<string, unknown>): string {
  const part = (o: unknown) =>
    Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'ES256K' })}.${part(payload)}.c2ln`;
}
const expIn = (ms: number) =>
  jwt({ exp: Math.floor((Date.now() + ms) / 1000) });

const FRESH_ACCESS = expIn(2 * HOUR);
const NEW_ACCESS = 'new-access-jwt';
const NEW_REFRESH = 'new-refresh-jwt';

function make() {
  const health = { markExpired: jest.fn().mockResolvedValue(undefined) };
  const svc = new ChannelService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    health as never,
    {} as never,
  );
  return { svc, health };
}

const row = (accessJwt: string, over: Record<string, unknown> = {}) => ({
  id: 9,
  workspaceId: 'ws',
  platform: 'bluesky',
  accountName: 'Cafe',
  isActive: true,
  accessToken: encrypt(accessJwt),
  refreshToken: encrypt('old-refresh-jwt'),
  tokenExpiresAt: null,
  ...over,
});

function refreshAnswers() {
  return jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(
      new Response(
        JSON.stringify({ accessJwt: NEW_ACCESS, refreshJwt: NEW_REFRESH }),
        { status: 200 },
      ) as never,
    );
}

beforeEach(() => {
  writes.length = 0;
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('ChannelService.getAccessToken - Bluesky freshness follows the JWT exp', () => {
  it('does not refresh a token with hours left, however old updatedAt is', async () => {
    channelRow = row(FRESH_ACCESS, {
      updatedAt: new Date(Date.now() - 3 * HOUR),
    });
    const fetchMock = refreshAnswers();

    await expect(make().svc.getAccessToken(9, 'ws')).resolves.toBe(
      FRESH_ACCESS,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
  });

  it('refreshes a token about to expire even when updatedAt is seconds old (the inbox poll)', async () => {
    channelRow = row(expIn(10 * MIN), {
      updatedAt: new Date(Date.now() - 5 * 1000),
    });
    const fetchMock = refreshAnswers();

    await expect(make().svc.getAccessToken(9, 'ws')).resolves.toBe(NEW_ACCESS);
    expect(fetchMock.mock.calls[0][0] as string).toContain(
      'com.atproto.server.refreshSession',
    );
    // Both rotated tokens are persisted; no tokenExpiresAt is ever written,
    // or TokenRefreshScheduler would hand the row to the OAuth refresher,
    // which cannot refresh Bluesky and would mark it expired.
    expect(writes).toHaveLength(1);
    expect(decrypt(writes[0].accessToken as string)).toBe(NEW_ACCESS);
    expect(decrypt(writes[0].refreshToken as string)).toBe(NEW_REFRESH);
    expect(writes[0]).not.toHaveProperty('tokenExpiresAt');
  });

  it('refreshes an already-expired token', async () => {
    channelRow = row(expIn(-5 * MIN), { updatedAt: new Date() });
    const fetchMock = refreshAnswers();

    await expect(make().svc.getAccessToken(9, 'ws')).resolves.toBe(NEW_ACCESS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refreshes a token it cannot decode', async () => {
    channelRow = row('not-a-jwt', { updatedAt: new Date() });
    const fetchMock = refreshAnswers();

    await expect(make().svc.getAccessToken(9, 'ws')).resolves.toBe(NEW_ACCESS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
