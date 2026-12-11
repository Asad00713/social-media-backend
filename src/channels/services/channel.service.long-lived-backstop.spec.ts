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
 * The publish-time backstop for Instagram and Threads 60-day tokens: when a
 * token is close to expiry, `getAccessToken` renews it before handing it out.
 * It used to read `updatedAt` as the token's age for Meta's 24-hour rule, and
 * the inbox poll rewrites `updatedAt` every 30 seconds, so it never renewed.
 */

const DAY = 24 * 60 * 60 * 1000;

function make() {
  return new ChannelService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { markExpired: jest.fn() } as never,
    {} as never,
  );
}

const row = (platform: string, daysLeft: number) => ({
  id: 11,
  workspaceId: 'ws',
  platform,
  accountName: 'Cafe',
  isActive: true,
  accessToken: encrypt('old-60-day-token'),
  refreshToken: null,
  tokenExpiresAt: new Date(Date.now() + daysLeft * DAY),
  // Written by the inbox poll a few seconds ago, as on every live channel.
  updatedAt: new Date(Date.now() - 5 * 1000),
});

beforeEach(() => {
  writes.length = 0;
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('ChannelService.getAccessToken - Instagram/Threads renewal backstop', () => {
  it('renews a Threads token 5 days from expiry although the row was written seconds ago', async () => {
    channelRow = row('threads', 5);
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify({ access_token: 'renewed', expires_in: 5183944 }),
          { status: 200 },
        ) as never,
      );

    await expect(make().getAccessToken(11, 'ws')).resolves.toBe('renewed');

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(`${url.origin}${url.pathname}`).toBe(
      'https://graph.threads.net/refresh_access_token',
    );
    expect(url.searchParams.get('grant_type')).toBe('th_refresh_token');
    expect(writes).toHaveLength(1);
    expect(decrypt(writes[0].accessToken as string)).toBe('renewed');
    expect(writes[0].tokenExpiresAt).toBeInstanceOf(Date);
  });

  it('leaves a token with 30 days left alone', async () => {
    channelRow = row('instagram', 30);
    const fetchMock = jest.spyOn(global, 'fetch');

    await expect(make().getAccessToken(11, 'ws')).resolves.toBe(
      'old-60-day-token',
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(writes).toHaveLength(0);
  });
});
