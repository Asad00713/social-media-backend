import { Logger } from '@nestjs/common';

jest.mock('../../drizzle/db', () => ({ db: {} }));

import { OAuthService } from './oauth.service';
import { ThreadsService } from './threads.service';

/**
 * The code exchange logged the app's client secret (its first 10 characters,
 * and in full inside the logged request body) and the authorization code.
 * Logs leave the process (Railway, Sentry breadcrumbs), so neither may ever
 * appear in one, whole or in part, on success or on failure.
 */

const SECRET = 'S3CR3T-app-secret-value-0123456789';
const CODE = 'AQD-authorization-code-abcdefghijklmnop';
const REDIRECT = 'https://api.schedura.test/channels/oauth/x/callback';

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
    .mockResolvedValue({ clientId: 'public-client-id', clientSecret: SECRET });
  return oauth;
}

let logged: string[];

beforeEach(() => {
  logged = [];
  const capture = (...args: unknown[]) => {
    logged.push(
      args
        .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
        .join(' '),
    );
  };
  for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(capture);
  }
  jest.spyOn(console, 'log').mockImplementation(capture);
  jest.spyOn(console, 'error').mockImplementation(capture);
});
afterEach(() => jest.restoreAllMocks());

function expectNoSecretsLogged() {
  const all = logged.join('\n');
  expect(all).not.toContain(SECRET);
  // Not even a prefix: "first 10 characters" was the old leak.
  expect(all).not.toContain(SECRET.slice(0, 6));
  expect(all).not.toContain('client_secret');
  expect(all).not.toContain(CODE);
  expect(all).not.toContain(CODE.slice(0, 10));
}

describe('OAuthService.exchangeCodeForTokens logs no secret and no code', () => {
  it('Instagram Business Login, on success', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(json({ access_token: 'ig-short', user_id: 1 }));

    await make().exchangeCodeForTokens('instagram', CODE, null, REDIRECT);

    expect(logged.length).toBeGreaterThan(0); // diagnostics still run
    expectNoSecretsLogged();
  });

  it('Instagram Business Login, on failure', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        json({ error_message: 'Invalid authorization code' }, 400),
      );

    await make()
      .exchangeCodeForTokens('instagram', CODE, null, REDIRECT)
      .catch(() => undefined);

    expectNoSecretsLogged();
  });

  it('the generic path (LinkedIn), whose request body carries the secret too', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(json({ access_token: 'li', expires_in: 5184000 }));

    await make().exchangeCodeForTokens('linkedin', CODE, null, REDIRECT);

    expectNoSecretsLogged();
  });

  it('Threads, including the long-lived swap', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(json({ access_token: 'th-short', user_id: '1' }))
      .mockResolvedValueOnce(
        json({ access_token: 'th-long', expires_in: 5183944 }),
      );

    await make().exchangeCodeForTokens('threads', CODE, null, REDIRECT);

    expectNoSecretsLogged();
  });
});
