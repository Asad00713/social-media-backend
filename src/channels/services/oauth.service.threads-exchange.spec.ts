import { BadRequestException, Logger } from '@nestjs/common';

jest.mock('../../drizzle/db', () => ({ db: {} }));

import { OAuthService } from './oauth.service';
import { ThreadsService } from './threads.service';

/**
 * Every Threads connect and reconnect (team connect, reconnect, a connect
 * link) lands in `exchangeCodeForTokens`. What it returns is what the
 * callback stores, and its `expiresIn` becomes `tokenExpiresAt`, which the
 * renewal cron needs. Threads' code exchange returns a ONE-hour token with
 * no `expires_in`, so it has to be swapped for the 60-day token here.
 */

const SHORT = 'SHORT-LIVED-threads-token-111';
const LONG = 'LONG-LIVED-threads-token-222';
const SECRET = 'threads-app-secret-333';
const CODE = 'auth-code-444';
const REDIRECT = 'https://api.schedura.test/channels/oauth/threads/callback';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function make() {
  const oauth = new OAuthService({} as never, new ThreadsService());
  jest
    .spyOn(
      oauth as unknown as { getPlatformCredentials: () => Promise<unknown> },
      'getPlatformCredentials',
    )
    .mockResolvedValue({ clientId: 'threads-client-id', clientSecret: SECRET });
  return oauth;
}

/** Threads' two token endpoints, answered by URL. */
function threadsFetch(exchange: () => Response) {
  return jest.spyOn(global, 'fetch').mockImplementation((input) => {
    const url = new URL(String(input as string));
    if (url.pathname === '/oauth/access_token') {
      return Promise.resolve(
        json({ access_token: SHORT, token_type: 'bearer', user_id: '42' }),
      );
    }
    if (url.pathname === '/access_token') return Promise.resolve(exchange());
    return Promise.reject(new Error(`unexpected fetch ${url.toString()}`));
  });
}

describe('OAuthService.exchangeCodeForTokens - Threads', () => {
  beforeEach(() => {
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
  });
  afterEach(() => jest.restoreAllMocks());

  it('returns the long-lived token and its real lifetime, not the 1-hour one', async () => {
    const fetchMock = threadsFetch(() =>
      json({ access_token: LONG, token_type: 'bearer', expires_in: 5183944 }),
    );

    const tokens = await make().exchangeCodeForTokens(
      'threads',
      CODE,
      null,
      REDIRECT,
    );

    expect(tokens.accessToken).toBe(LONG);
    expect(tokens.expiresIn).toBe(5183944);
    expect(tokens.refreshToken).toBeNull();

    // The swap carried the SHORT token from the code exchange and the secret
    // of the same app.
    const swap = fetchMock.mock.calls
      .map(([input]) => new URL(String(input as string)))
      .find((u) => u.pathname === '/access_token');
    expect(swap?.searchParams.get('grant_type')).toBe('th_exchange_token');
    expect(swap?.searchParams.get('access_token')).toBe(SHORT);
    expect(swap?.searchParams.get('client_secret')).toBe(SECRET);
  });

  it('fails the connect when the exchange fails, instead of storing a 1-hour token', async () => {
    threadsFetch(() =>
      json({ error: { message: 'Session has expired' } }, 400),
    );

    const err = await make()
      .exchangeCodeForTokens('threads', CODE, null, REDIRECT)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toContain('Session has expired');
  });

  it('leaves the other platforms’ code exchange alone', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        json({ access_token: 'li-token', expires_in: 5184000 }),
      );

    const tokens = await make().exchangeCodeForTokens(
      'linkedin',
      CODE,
      null,
      'https://api.schedura.test/channels/oauth/linkedin/callback',
    );

    expect(tokens.accessToken).toBe('li-token');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
