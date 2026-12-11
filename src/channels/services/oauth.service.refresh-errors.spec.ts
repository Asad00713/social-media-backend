import { BadRequestException, Logger } from '@nestjs/common';

jest.mock('../../drizzle/db', () => ({ db: {} }));

import { OAuthService } from './oauth.service';
import { TokenRefreshError } from '../lib/token-refresh-error';

/**
 * A failed OAuth refresh used to be one undifferentiated error, and every
 * caller marked the channel expired on it. A Google 503, an X 429 or a
 * network blip is not a dead grant: the refresh token still works and the
 * next run would succeed. Callers need to tell the two apart, so the error
 * says whether the platform actually refused the grant.
 */

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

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

async function refreshError(): Promise<TokenRefreshError> {
  const err = await make()
    .refreshAccessToken('youtube', 'refresh-token')
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(TokenRefreshError);
  // Still a 400 to HTTP callers, as before.
  expect(err).toBeInstanceOf(BadRequestException);
  // Its own HTTP status stays 400 whatever the platform answered.
  expect((err as BadRequestException).getStatus()).toBe(400);
  return err as TokenRefreshError;
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('OAuthService.refreshAccessToken failure kinds', () => {
  it.each([
    [400, { error: 'invalid_grant', error_description: 'Token revoked' }],
    [401, { error: 'invalid_token' }],
  ])('a %i refusal is definitive: the grant is dead', async (status, body) => {
    jest.spyOn(global, 'fetch').mockResolvedValue(json(body, status));
    const err = await refreshError();
    expect(err.definitive).toBe(true);
    expect(err.platformStatus).toBe(status);
  });

  it.each([500, 502, 503, 504, 429, 408])(
    'a %i is transient: the platform did not decide',
    async (status) => {
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(json({ error: 'backend_error' }, status));
      const err = await refreshError();
      expect(err.definitive).toBe(false);
      expect(err.platformStatus).toBe(status);
    },
  );

  it('a network failure is transient', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new TypeError('fetch failed'));
    const err = await refreshError();
    expect(err.definitive).toBe(false);
    expect(err.platformStatus).toBeUndefined();
  });

  it('a 200 without an access token is definitive, not a token of "undefined"', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(json({ error: 'invalid_grant' }, 200));
    const err = await refreshError();
    expect(err.definitive).toBe(true);
  });
});
