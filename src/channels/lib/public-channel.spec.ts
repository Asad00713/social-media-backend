/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- test doubles are loosely typed */
import { publicChannels, toPublicChannel } from './public-channel';

/**
 * Security (found in the role-permissions review): every channel response
 * carried the channel's full `metadata` to anyone with posts:view, Viewers
 * included - X's OAuth 1.0a token and secret, a Facebook user token for ads,
 * whatever a connect flow stored. Client responses now go through ONE
 * public serializer that removes secret-named keys at any depth. The server
 * keeps reading the full metadata (publishers need those tokens).
 */
const channel = (metadata: Record<string, unknown>, over = {}) => ({
  id: 7,
  workspaceId: 'ws',
  platform: 'twitter',
  platformAccountId: '12345',
  accountName: 'Acme',
  username: 'acme',
  metadata,
  // The frontend reads these four (reconnect copy, health): kept.
  tokenExpiresAt: '2026-12-31T00:00:00.000Z',
  isTokenExpired: false,
  hasRefreshToken: true,
  refreshTokenExpiresInDays: 30,
  ...over,
});

describe('toPublicChannel', () => {
  it('removes the secrets and keeps the safe keys the UI reads', () => {
    const out = toPublicChannel(
      channel({
        oauth_token: 'tok',
        oauth_token_secret: 'sec',
        accessToken: 'at',
        refreshToken: 'rt',
        nested: { client_secret: 'cs', keep: 'yes' },
        instanceUrl: 'https://mastodon.social',
        pageId: 'p1',
        profileUrl: 'https://x.com/acme',
      }),
    );
    expect(out.metadata).toEqual({
      nested: { keep: 'yes' },
      instanceUrl: 'https://mastodon.social',
      pageId: 'p1',
      profileUrl: 'https://x.com/acme',
    });
    expect(out).toMatchObject({
      id: 7,
      platform: 'twitter',
      platformAccountId: '12345',
      username: 'acme',
      tokenExpiresAt: '2026-12-31T00:00:00.000Z',
      isTokenExpired: false,
      hasRefreshToken: true,
      refreshTokenExpiresInDays: 30,
    });
  });

  it.each([
    'oauthToken',
    'oauthTokenSecret',
    'oauth_token',
    'oauth_token_secret',
    'accessToken',
    'access_token',
    'refreshToken',
    'refresh_token',
    'accessJwt',
    'refreshJwt',
    'fbUserAccessToken',
    'pageAccessToken',
    'botToken',
    'clientSecret',
    'client_secret',
    'webhookSecret',
    'apiKey',
    'api_key',
    'accessKey',
    'access_key',
    'accessKeyId',
    'password',
    'sessionId',
    'session',
    'cookie',
    'cookies',
    'signature',
    'code_verifier',
    'oauthVerifier',
    'privateKey',
    'credentials',
    'BearerToken',
    'ACCESS_TOKEN',
  ])('drops metadata.%s', (key) => {
    const out = toPublicChannel(channel({ [key]: 'x', safe: 1 }));
    expect(out.metadata).toEqual({ safe: 1 });
  });

  it.each([
    'instanceUrl',
    'pageId',
    'pageName',
    'boards',
    'avatarUrl',
    'username',
    'profileUrl',
    'did',
    'handle',
    'isOrganization',
    'igUserId',
    'defaultBoardId',
  ])('keeps metadata.%s', (key) => {
    const out = toPublicChannel(channel({ [key]: 'v' }));
    expect(out.metadata).toEqual({ [key]: 'v' });
  });

  it('removes secrets inside arrays and nested objects', () => {
    const out = toPublicChannel(
      channel({
        pages: [
          { id: 'a', name: 'A', access_token: 'x' },
          { id: 'b', name: 'B', tokens: { page: 'y' } },
        ],
      }),
    );
    expect(out.metadata).toEqual({
      pages: [
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
      ],
    });
  });

  it('drops top-level secret columns a raw row would carry', () => {
    const out = toPublicChannel(
      channel({}, { accessToken: 'enc', refreshToken: 'enc', tokenScope: 's' }),
    );
    expect(out).not.toHaveProperty('accessToken');
    expect(out).not.toHaveProperty('refreshToken');
    expect(out).not.toHaveProperty('tokenScope');
  });

  it("keeps the channel page's refresh cooldown (top level only)", () => {
    const out = toPublicChannel(
      channel(
        { refresh: 'secret-looking' },
        { refresh: { nextAllowedAt: '2026-12-11T10:00:00.000Z' } },
      ),
    );
    expect(out).toMatchObject({
      refresh: { nextAllowedAt: '2026-12-11T10:00:00.000Z' },
    });
    expect(out.metadata).toEqual({});
  });

  it('never changes the object the server keeps', () => {
    const stored = channel({ oauthToken: 'tok', instanceUrl: 'u' });
    toPublicChannel(stored);
    expect(stored.metadata).toEqual({ oauthToken: 'tok', instanceUrl: 'u' });
  });
});

describe('publicChannels (a whole response body)', () => {
  const secretChannel = () => channel({ oauthToken: 'tok', pageId: 'p' });

  it('redacts a channel at the top level, in a wrapper and in a list', () => {
    expect((publicChannels(secretChannel()) as any).metadata).toEqual({
      pageId: 'p',
    });
    const wrapped = publicChannels({
      channel: secretChannel(),
      message: 'ok',
    }) as any;
    expect(wrapped.message).toBe('ok');
    expect(wrapped.channel.metadata).toEqual({ pageId: 'p' });
    const list = publicChannels([secretChannel(), secretChannel()]) as any[];
    expect(list.map((c) => c.metadata)).toEqual([
      { pageId: 'p' },
      { pageId: 'p' },
    ]);
  });

  it('leaves values that are not channel rows alone', () => {
    const at = new Date('2026-12-10T00:00:00.000Z');
    const body = { pages: [{ id: 'x', accessToken: 'page-token' }], at };
    expect(publicChannels(body)).toEqual(body);
    expect((publicChannels(body) as any).at).toBe(at);
    expect(publicChannels(undefined)).toBeUndefined();
    expect(publicChannels('text')).toBe('text');
  });
});
