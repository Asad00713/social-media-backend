import { BadRequestException, Logger } from '@nestjs/common';
import { ThreadsService } from './threads.service';

/**
 * The Threads code exchange hands back a SHORT-lived user token: one hour,
 * no `expires_in`. Stored as-is it dies an hour after every connect, so it
 * has to be swapped for the 60-day token under `th_exchange_token` while it
 * is still alive ("Expired short-lived tokens cannot be exchanged").
 */

const SHORT = 'SHORT-LIVED-threads-token-111';
const LONG = 'LONG-LIVED-threads-token-222';
const SECRET = 'threads-app-secret-333';
const SIXTY_DAYS_S = 60 * 24 * 60 * 60;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('ThreadsService.exchangeForLongLivedToken', () => {
  let logged: string[];

  beforeEach(() => {
    logged = [];
    const capture = (...args: unknown[]) => {
      logged.push(args.map((a) => String(a)).join(' '));
    };
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(capture);
    }
  });
  afterEach(() => jest.restoreAllMocks());

  it('sends the short-lived token and the app secret under th_exchange_token', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        json({ access_token: LONG, token_type: 'bearer', expires_in: 5183944 }),
      );

    const out = await new ThreadsService().exchangeForLongLivedToken(
      SHORT,
      SECRET,
    );

    expect(out).toEqual({ accessToken: LONG, expiresIn: 5183944 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [target, init] = fetchMock.mock.calls[0];
    const url = new URL(target as string);
    // The token endpoints live at the graph root, on the same host the
    // verified `th_refresh_token` renewal uses.
    expect(`${url.origin}${url.pathname}`).toBe(
      'https://graph.threads.net/access_token',
    );
    expect(url.searchParams.get('grant_type')).toBe('th_exchange_token');
    expect(url.searchParams.get('client_secret')).toBe(SECRET);
    expect(url.searchParams.get('access_token')).toBe(SHORT);
    expect(init?.method ?? 'GET').toBe('GET');
  });

  it('assumes Meta’s documented 60 days when expires_in is missing', async () => {
    // A null lifetime would leave tokenExpiresAt empty, and the renewal cron
    // skips rows without one: the token would lapse unrenewed at day 60.
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(json({ access_token: LONG, token_type: 'bearer' }));

    const out = await new ThreadsService().exchangeForLongLivedToken(
      SHORT,
      SECRET,
    );
    expect(out).toEqual({ accessToken: LONG, expiresIn: SIXTY_DAYS_S });
  });

  it('throws with Meta’s reason when the exchange is refused', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      json(
        {
          error: {
            message: 'Error validating access token: Session has expired',
            type: 'OAuthException',
            code: 190,
          },
        },
        400,
      ),
    );

    const err = await new ThreadsService()
      .exchangeForLongLivedToken(SHORT, SECRET)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toContain('Session has expired');
  });

  it('throws when Meta answers without an access_token', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(json({ token_type: 'bearer', expires_in: 5183944 }));

    await expect(
      new ThreadsService().exchangeForLongLivedToken(SHORT, SECRET),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('never logs the app secret or either token, on success or failure', async () => {
    const svc = new ThreadsService();
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(json({ access_token: LONG, expires_in: 5183944 }))
      .mockResolvedValueOnce(
        json({ error: { message: 'Invalid OAuth access token' } }, 400),
      );

    await svc.exchangeForLongLivedToken(SHORT, SECRET);
    await svc.exchangeForLongLivedToken(SHORT, SECRET).catch(() => undefined);

    const all = logged.join('\n');
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(SHORT);
    expect(all).not.toContain(LONG);
  });
});
