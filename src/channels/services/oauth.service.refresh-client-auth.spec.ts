import { Logger } from '@nestjs/common';

jest.mock('../../drizzle/db', () => ({ db: {} }));

import { OAuthService } from './oauth.service';

/**
 * A refresh must authenticate the client the way the platform's token
 * endpoint demands, the same way the code exchange already does. Pinterest
 * documents HTTP Basic (client_id:client_secret) for its refresh_token grant,
 * and the code exchange here sends Basic for it, but the refresh sent the
 * credentials in the body: a refused refresh, which marks the channel
 * expired, 30 minutes before its 30-day access token runs out.
 */

const BASIC = `Basic ${Buffer.from('cid:secret').toString('base64')}`;

function make() {
  const oauth = new OAuthService({} as never, {} as never);
  jest
    .spyOn(
      oauth as unknown as { getPlatformCredentials: () => Promise<unknown> },
      'getPlatformCredentials',
    )
    .mockResolvedValue({ clientId: 'cid', clientSecret: 'secret' });
  return oauth;
}

function sent(fetchMock: jest.SpyInstance) {
  const calls = fetchMock.mock.calls as Array<[string, RequestInit]>;
  const init = calls[0][1];
  const headers = init.headers as Record<string, string>;
  const body = new URLSearchParams(init.body as string);
  return { headers, body };
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('OAuthService.refreshAccessToken client authentication', () => {
  it.each(['pinterest', 'twitter', 'reddit'] as const)(
    '%s: HTTP Basic, and no secret in the body',
    async (platform) => {
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(
          new Response(
            JSON.stringify({ access_token: 'new', expires_in: 2592000 }),
            { status: 200 },
          ),
        );

      await make().refreshAccessToken(platform, 'refresh-token');

      const { headers, body } = sent(fetchMock);
      expect(headers['Authorization']).toBe(BASIC);
      expect(body.get('client_secret')).toBeNull();
      expect(body.get('grant_type')).toBe('refresh_token');
      expect(body.get('refresh_token')).toBe('refresh-token');
    },
  );

  it('other platforms keep the credentials in the body', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ access_token: 'new', expires_in: 3599 }), {
        status: 200,
      }),
    );

    await make().refreshAccessToken('youtube', 'refresh-token');

    const { headers, body } = sent(fetchMock);
    expect(headers['Authorization']).toBeUndefined();
    expect(body.get('client_id')).toBe('cid');
    expect(body.get('client_secret')).toBe('secret');
  });
});
