/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/require-await -- test doubles are loosely typed */

import { Logger } from '@nestjs/common';
import { FacebookService } from './facebook.service';

/**
 * "Choose the Pages to connect" lists what `getUserPages` returns. A user who
 * ticks several Pages on Facebook's consent screen must see all of them, so
 * the list is `/me/accounts` (every page of it) PLUS every Page the token's
 * `granular_scopes` grant that `/me/accounts` left out - Pages reached
 * through a Business Portfolio are missing from `/me/accounts` without
 * `business_management`, which the publishing app cannot ask for.
 *
 * Every Graph reply here carries real-looking tokens, and the last block
 * asserts that none of them ever reaches a log line.
 */

const USER_TOKEN = 'EAAuserTOKENsecret0123456789abcdef';
const pageToken = (id: string) => `EAApageTOKEN${id}secret0123456789`;

const GRAPH = 'https://graph.facebook.com/v18.0';

interface Reply {
  status?: number;
  body: unknown;
}

const rawPage = (id: string) => ({
  id,
  name: `Page ${id}`,
  access_token: pageToken(id),
  category: 'Cafe',
  followers_count: 10,
  fan_count: 12,
});

const grant = (...ids: string[]): Reply => ({
  body: {
    data: {
      app_id: '999',
      is_valid: true,
      scopes: ['pages_show_list', 'pages_manage_posts'],
      granular_scopes: [
        { scope: 'pages_show_list', target_ids: ids },
        { scope: 'pages_manage_posts', target_ids: ids.slice(0, 1) },
      ],
    },
  },
});

/** A classic-login token: no granular_scopes at all. */
const NO_GRANT: Reply = {
  body: {
    data: {
      app_id: '999',
      is_valid: true,
      scopes: ['pages_show_list', 'pages_manage_posts'],
    },
  },
};

const accountsPage = (ids: string[], next?: string): Reply => ({
  body: {
    data: ids.map(rawPage),
    paging: {
      cursors: { before: 'b', after: 'a' },
      ...(next ? { next } : {}),
    },
  },
});

/** A `paging.next` the way Graph writes it: the user token rides along. */
const nextUrl = (cursor: string) =>
  `${GRAPH}/42/accounts?access_token=${USER_TOKEN}&fields=id%2Cname%2Caccess_token&limit=25&after=${cursor}`;

describe('FacebookService.getUserPages', () => {
  let service: FacebookService;
  let fetchMock: jest.Mock;
  let accounts: (url: URL) => Reply;
  let debugToken: (url: URL) => Reply;
  let pages: Record<string, Reply | (() => never)>;
  let logged: string[];
  const realFetch = global.fetch;

  const show = (arg: unknown): string => {
    if (typeof arg === 'string') return arg;
    if (arg instanceof Error) return `${arg.message} ${arg.stack ?? ''}`;
    return JSON.stringify(arg);
  };

  const urls = () =>
    fetchMock.mock.calls.map(([input]) => new URL(String(input)));
  const accountsCalls = () =>
    urls().filter((u) => u.pathname.endsWith('/accounts'));
  const pageCalls = () =>
    urls()
      .filter(
        (u) =>
          !u.pathname.endsWith('/accounts') &&
          !u.pathname.endsWith('/debug_token'),
      )
      .map((u) => u.pathname.split('/').pop());

  beforeEach(() => {
    service = new FacebookService();
    accounts = () => accountsPage([]);
    debugToken = () => NO_GRANT;
    pages = {};
    logged = [];

    fetchMock = jest.fn().mockImplementation(async (input: unknown) => {
      const url = new URL(String(input));
      let reply: Reply;
      if (url.pathname.endsWith('/accounts')) {
        reply = accounts(url);
      } else if (url.pathname.endsWith('/debug_token')) {
        reply = debugToken(url);
      } else {
        const id = url.pathname.split('/').pop() ?? '';
        const route = pages[id];
        // A function route stands for a request that throws.
        if (typeof route === 'function') return route();
        reply = route ?? {
          status: 400,
          body: { error: { message: 'Unknown object', code: 803 } },
        };
      }
      const status = reply.status ?? 200;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => reply.body,
        text: async () => JSON.stringify(reply.body),
      };
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          logged.push(args.map(show).join(' '));
        });
    }
  });

  afterEach(() => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
  });

  describe('the union of /me/accounts and the granted Pages', () => {
    it('adds every granted Page /me/accounts left out, fetched one by one, without duplicates', async () => {
      accounts = () => accountsPage(['111']);
      debugToken = () => grant('111', '222', '333');
      pages = {
        '222': { body: rawPage('222') },
        '333': { body: rawPage('333') },
      };

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['111', '222', '333']);
      // Only the missing ones are fetched; 111 came with /me/accounts.
      expect(pageCalls()).toEqual(['222', '333']);
      // A Page found through the grant carries its own Page token, so it
      // can be connected the same way (connect calls getPage too).
      expect(result[1].accessToken).toBe(pageToken('222'));
      expect(result[2].name).toBe('Page 333');
    });

    it('keeps the /me/accounts order first, then the granted extras', async () => {
      accounts = () => accountsPage(['555', '111']);
      debugToken = () => grant('333', '111', '222');
      pages = {
        '222': { body: rawPage('222') },
        '333': { body: rawPage('333') },
      };

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['555', '111', '333', '222']);
    });

    it('still finds the granted Pages when /me/accounts is empty (the old fallback)', async () => {
      accounts = () => accountsPage([]);
      debugToken = () => grant('222');
      pages = { '222': { body: rawPage('222') } };

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['222']);
    });

    it('returns /me/accounts alone, and fetches nothing more, for a token without granular_scopes', async () => {
      accounts = () => accountsPage(['111']);
      debugToken = () => NO_GRANT;

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['111']);
      expect(pageCalls()).toEqual([]);
    });

    it('fetches nothing more when the grant lists only Pages /me/accounts already returned', async () => {
      accounts = () => accountsPage(['111', '222']);
      debugToken = () => grant('222', '111');

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['111', '222']);
      expect(pageCalls()).toEqual([]);
    });

    it('matches granted ids sent as numbers (the reference types target_ids int[])', async () => {
      accounts = () => accountsPage(['111']);
      debugToken = () => ({
        body: {
          data: {
            is_valid: true,
            granular_scopes: [
              { scope: 'pages_show_list', target_ids: [111, 222] },
            ],
          },
        },
      });
      pages = { '222': { body: rawPage('222') } };

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['111', '222']);
      expect(pageCalls()).toEqual(['222']);
    });

    it('leaves the /me/accounts list as it was when the grant cannot be read', async () => {
      accounts = () => accountsPage(['111']);
      debugToken = () => ({
        status: 400,
        body: {
          error: {
            message:
              '(#100) You must provide an app access token, or a user access token that is an owner or developer of the app',
            type: 'OAuthException',
            code: 100,
          },
        },
      });

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['111']);
    });
  });

  describe('a granted Page that cannot be read', () => {
    it('is skipped when Graph refuses it, and the others are still returned', async () => {
      accounts = () => accountsPage(['111']);
      debugToken = () => grant('222', '333', '444');
      pages = {
        '222': {
          status: 400,
          body: {
            error: {
              message: 'Unsupported get request.',
              type: 'GraphMethodException',
              code: 100,
            },
          },
        },
        '333': { body: rawPage('333') },
        '444': { body: rawPage('444') },
      };

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['111', '333', '444']);
      expect(logged.some((line) => line.includes('222'))).toBe(true);
    });

    it('is skipped when the request itself throws', async () => {
      accounts = () => accountsPage(['111']);
      debugToken = () => grant('222', '333');
      pages = {
        '222': () => {
          throw new TypeError('fetch failed');
        },
        '333': { body: rawPage('333') },
      };

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['111', '333']);
    });

    it('is skipped when Graph says the token cannot read it (getPage returns null)', async () => {
      accounts = () => accountsPage(['111']);
      debugToken = () => grant('222', '333');
      pages = {
        '222': {
          status: 400,
          body: {
            error: {
              message: 'Session expired',
              type: 'OAuthException',
              code: 190,
            },
          },
        },
        '333': { body: rawPage('333') },
      };

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['111', '333']);
    });
  });

  describe('paging through /me/accounts', () => {
    it('follows paging.next and returns every page of results', async () => {
      accounts = (url) =>
        url.searchParams.get('after') === 'c2'
          ? accountsPage(['333'])
          : accountsPage(['111', '222'], nextUrl('c2'));

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['111', '222', '333']);
      expect(accountsCalls()).toHaveLength(2);
      expect(String(fetchMock.mock.calls[1][0])).toBe(nextUrl('c2'));
    });

    it('stops after 10 requests even when Graph keeps offering a next page', async () => {
      let served = 0;
      accounts = () => {
        served += 1;
        return accountsPage([`p${served}`], nextUrl(`c${served + 1}`));
      };

      const result = await service.getUserPages(USER_TOKEN);

      expect(accountsCalls()).toHaveLength(10);
      expect(result).toHaveLength(10);
    });

    it('lists a Page once when two pages of results overlap', async () => {
      accounts = (url) =>
        url.searchParams.get('after') === 'c2'
          ? accountsPage(['222', '333'])
          : accountsPage(['111', '222'], nextUrl('c2'));

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['111', '222', '333']);
    });

    it('keeps the Pages it has when a later page of results fails', async () => {
      accounts = (url) =>
        url.searchParams.get('after') === 'c2'
          ? {
              status: 500,
              body: { error: { message: 'Please retry', code: 2 } },
            }
          : accountsPage(['111'], nextUrl('c2'));
      debugToken = () => grant('222');
      pages = { '222': { body: rawPage('222') } };

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['111', '222']);
    });

    it('never sends the user token to a next link off graph.facebook.com', async () => {
      accounts = () =>
        accountsPage(
          ['111'],
          `https://evil.example/accounts?access_token=${USER_TOKEN}`,
        );

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['111']);
      expect(urls().some((u) => u.hostname === 'evil.example')).toBe(false);
    });

    it('still throws when the FIRST page of /me/accounts is refused', async () => {
      accounts = () => ({
        status: 400,
        body: {
          error: {
            message: 'Error validating access token',
            type: 'OAuthException',
            code: 190,
          },
        },
      });

      await expect(service.getUserPages(USER_TOKEN)).rejects.toThrow(
        'Error validating access token',
      );
    });
  });

  /**
   * `/debug_token` answers only "an app access token or an app developer's
   * user access token" (debug_token reference). A customer's own token gets
   * "(#100) You must provide an app access token, or a user access token
   * that is an owner or developer of the app", so asking with the user
   * token read the grant for the app's developers alone.
   */
  describe('reading the grant (/debug_token)', () => {
    const APP_ID = '999000111';
    const APP_SECRET = 'appSECRETabcdef0123456789abcdef01';
    const APP_TOKEN = `${APP_ID}|${APP_SECRET}`;
    const saved = {
      id: process.env.FACEBOOK_CLIENT_ID,
      secret: process.env.FACEBOOK_CLIENT_SECRET,
    };
    const restore = (key: string, value: string | undefined) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    const debugCalls = () =>
      urls().filter((u) => u.pathname.endsWith('/debug_token'));
    const NOT_A_DEVELOPER: Reply = {
      status: 400,
      body: {
        error: {
          message:
            '(#100) You must provide an app access token, or a user access token that is an owner or developer of the app',
          type: 'OAuthException',
          code: 100,
        },
      },
    };

    beforeEach(() => {
      process.env.FACEBOOK_CLIENT_ID = APP_ID;
      process.env.FACEBOOK_CLIENT_SECRET = APP_SECRET;
      accounts = () => accountsPage(['111']);
      pages = { '222': { body: rawPage('222') } };
    });

    afterEach(() => {
      restore('FACEBOOK_CLIENT_ID', saved.id);
      restore('FACEBOOK_CLIENT_SECRET', saved.secret);
    });

    it('asks with the app access token, so a customer who is not a developer gets their Pages', async () => {
      debugToken = (url) =>
        url.searchParams.get('access_token') === APP_TOKEN
          ? grant('111', '222')
          : NOT_A_DEVELOPER;

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['111', '222']);
      expect(debugCalls()).toHaveLength(1);
      expect(debugCalls()[0].searchParams.get('access_token')).toBe(APP_TOKEN);
      expect(debugCalls()[0].searchParams.get('input_token')).toBe(USER_TOKEN);
    });

    it('falls back to the user token when Graph refuses the app token', async () => {
      debugToken = (url) =>
        url.searchParams.get('access_token') === USER_TOKEN
          ? grant('111', '222')
          : {
              status: 400,
              body: {
                error: {
                  message: 'Invalid OAuth access token signature.',
                  type: 'OAuthException',
                  code: 190,
                },
              },
            };

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['111', '222']);
      expect(
        debugCalls().map((u) => u.searchParams.get('access_token')),
      ).toEqual([APP_TOKEN, USER_TOKEN]);
    });

    it('falls back when Graph answers but says the token is not valid for that app', async () => {
      debugToken = (url) =>
        url.searchParams.get('access_token') === USER_TOKEN
          ? grant('111', '222')
          : {
              body: {
                data: {
                  is_valid: false,
                  error: {
                    code: 190,
                    message: 'The token does not belong to this application',
                  },
                },
              },
            };

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['111', '222']);
      expect(debugCalls()).toHaveLength(2);
    });

    it('asks with the user token, as before, when the app credentials are not set', async () => {
      delete process.env.FACEBOOK_CLIENT_ID;
      delete process.env.FACEBOOK_CLIENT_SECRET;
      debugToken = () => grant('111', '222');

      const result = await service.getUserPages(USER_TOKEN);

      expect(result.map((p) => p.id)).toEqual(['111', '222']);
      expect(
        debugCalls().map((u) => u.searchParams.get('access_token')),
      ).toEqual([USER_TOKEN]);
    });

    it('never logs the app secret, even when Graph echoes the app token', async () => {
      debugToken = () => ({
        status: 400,
        body: {
          error: {
            message: `Malformed access token ${APP_TOKEN}`,
            type: 'OAuthException',
            code: 190,
          },
        },
      });

      await service.getUserPages(USER_TOKEN);

      expect(logged.length).toBeGreaterThan(0);
      for (const line of logged) {
        expect(line).not.toContain(APP_SECRET);
        expect(line).not.toContain(USER_TOKEN);
      }
    });
  });

  describe('logging', () => {
    const secrets = () => [
      USER_TOKEN,
      // Even a prefix of the user token is too much (the old log printed 20 chars).
      USER_TOKEN.slice(0, 20),
      ...['111', '222', '333', '444'].map(pageToken),
    ];

    const expectNoSecretLogged = () => {
      expect(logged.length).toBeGreaterThan(0);
      for (const line of logged) {
        for (const secret of secrets()) {
          expect(line).not.toContain(secret);
        }
      }
    };

    it('never logs the user token or a Page access token', async () => {
      accounts = (url) =>
        url.searchParams.get('after') === 'c2'
          ? accountsPage(['222'])
          : accountsPage(['111'], nextUrl('c2'));
      debugToken = () => grant('111', '333', '444');
      pages = {
        '333': { body: rawPage('333') },
        // Graph can echo a token back inside an error message.
        '444': {
          status: 400,
          body: {
            error: {
              message: `Malformed access token ${USER_TOKEN}`,
              type: 'OAuthException',
              code: 100,
            },
          },
        },
      };

      await service.getUserPages(USER_TOKEN);

      expectNoSecretLogged();
    });

    it('never logs a token when /me/accounts or the grant fails', async () => {
      accounts = () => ({
        status: 400,
        body: {
          error: {
            message: `Malformed access token ${USER_TOKEN}`,
            type: 'OAuthException',
            code: 190,
          },
        },
      });

      await expect(service.getUserPages(USER_TOKEN)).rejects.toThrow();
      expectNoSecretLogged();

      logged = [];
      accounts = () => accountsPage(['111']);
      debugToken = () => ({
        status: 400,
        body: {
          error: {
            message: `Malformed access token ${USER_TOKEN}`,
            code: 190,
          },
        },
      });
      await service.getUserPages(USER_TOKEN);
      expectNoSecretLogged();
    });

    it('logs one diagnostic line with the counts and ids, and which ids the grant added', async () => {
      accounts = () => accountsPage(['111']);
      debugToken = () => grant('111', '222', '333');
      pages = {
        '222': { body: rawPage('222') },
        '333': { body: rawPage('333') },
      };

      await service.getUserPages(USER_TOKEN);

      const line = logged.find((l) => /added from grant/i.test(l));
      expect(line).toBeDefined();
      expect(line).toContain('111');
      expect(line).toMatch(/added from grant[^\n]*222[^\n]*333/i);
    });
  });
});
