/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- test doubles are loosely typed */
import 'reflect-metadata';
import type { ExecutionContext } from '@nestjs/common';
import { INTERCEPTORS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of } from 'rxjs';
import type { WorkspaceRole } from '../workspace-members/role-capabilities';
import type { WorkspaceRoleService } from '../workspace-members/workspace-role.service';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { ChannelHubController } from './channel-hub.controller';
import { ChannelPageController } from './channel-page/channel-page.controller';
import { ChannelsController } from './channels.controller';
import { PublicChannelsInterceptor } from './lib/public-channels.interceptor';

/**
 * Every controller that answers with channel rows runs its responses through
 * the public serializer (PublicChannelsInterceptor, class level, so every
 * route of the controller - list, get, update, completeOAuth and every
 * connect flow that returns the new channel - is covered, today's and
 * tomorrow's). Here the real role guard runs first, as in production.
 */
const WS = '11111111-1111-4111-8111-111111111111';

const secretChannel = () => ({
  id: 7,
  workspaceId: WS,
  platform: 'twitter',
  platformAccountId: '12345',
  accountName: 'Acme',
  metadata: {
    oauth_token: 'tok',
    oauth_token_secret: 'sec',
    accessToken: 'at',
    refreshToken: 'rt',
    nested: { client_secret: 'cs' },
    instanceUrl: 'https://mastodon.social',
    pageId: 'p1',
  },
  tokenExpiresAt: null,
  isTokenExpired: false,
  hasRefreshToken: true,
  refreshTokenExpiresInDays: null,
});

const SAFE_METADATA = {
  nested: {},
  instanceUrl: 'https://mastodon.social',
  pageId: 'p1',
};

const interceptorsOf = (ctrl: object): unknown[] =>
  (Reflect.getMetadata(INTERCEPTORS_METADATA, ctrl) as unknown[]) ?? [];

describe('channel controllers use the public serializer', () => {
  it.each([
    ['ChannelsController', ChannelsController],
    ['ChannelHubController', ChannelHubController],
    ['ChannelPageController', ChannelPageController],
  ])('%s carries PublicChannelsInterceptor on every route', (_n, ctrl) => {
    expect(interceptorsOf(ctrl)).toContain(PublicChannelsInterceptor);
  });
});

/** Runs `handler` the way Nest does: role guard, then the interceptor. */
async function asRole(
  role: WorkspaceRole,
  ctrl: object,
  handlerName: string,
  call: () => Promise<unknown>,
): Promise<unknown> {
  const roles = {
    getRole: jest.fn(() => Promise.resolve(role)),
    isPlatformSuperAdmin: jest.fn(() => Promise.resolve(false)),
  } as unknown as WorkspaceRoleService;
  const proto = (ctrl as { prototype: Record<string, object> }).prototype;
  const ctx = {
    switchToHttp: () => ({
      getRequest: () => ({
        user: { userId: 'u1' },
        params: { workspaceId: WS, channelId: '7' },
      }),
    }),
    getHandler: () => proto[handlerName],
    getClass: () => ctrl,
  } as unknown as ExecutionContext;
  await new WorkspaceRoleGuard(new Reflector(), roles).canActivate(ctx);
  const body = await call();
  return lastValueFrom(
    new PublicChannelsInterceptor().intercept(ctx, { handle: () => of(body) }),
  );
}

function channelsController() {
  const c: any = Object.create(ChannelsController.prototype);
  c.channelService = {
    getWorkspaceChannels: jest.fn(async () => [secretChannel()]),
    getChannelById: jest.fn(async () => secretChannel()),
    updateChannel: jest.fn(async () => secretChannel()),
    createChannel: jest.fn(async () => secretChannel()),
  };
  return c;
}

describe('GET channels, for every role that can see them', () => {
  it.each<WorkspaceRole>(['GUEST', 'MEMBER', 'OWNER'])(
    'GET /channels/workspaces/:ws as %s: no secrets, safe keys kept',
    async (role) => {
      const c = channelsController();
      const body = (await asRole(
        role,
        ChannelsController,
        'getWorkspaceChannels',
        () => c.getWorkspaceChannels(WS, {}),
      )) as any[];
      expect(body[0].metadata).toEqual(SAFE_METADATA);
    },
  );

  it.each<WorkspaceRole>(['GUEST', 'MEMBER', 'OWNER'])(
    'GET /channels/workspaces/:ws/:channelId as %s: no secrets, safe keys kept',
    async (role) => {
      const c = channelsController();
      const body = (await asRole(role, ChannelsController, 'getChannel', () =>
        c.getChannel(WS, '7'),
      )) as any;
      expect(body.metadata).toEqual(SAFE_METADATA);
    },
  );
});

describe('the write routes answer with the public channel too', () => {
  it('PUT .../:channelId (MEMBER)', async () => {
    const c = channelsController();
    const body = (await asRole(
      'MEMBER',
      ChannelsController,
      'updateChannel',
      () => c.updateChannel(WS, '7', { accountName: 'x' }),
    )) as any;
    expect(body.metadata).toEqual(SAFE_METADATA);
  });

  it('POST .../complete-oauth (OWNER)', async () => {
    const c = channelsController();
    const body = (await asRole(
      'OWNER',
      ChannelsController,
      'completeOAuth',
      () => c.completeOAuth(WS, { userId: 'u1' }, {}),
    )) as any;
    expect(body.metadata).toEqual(SAFE_METADATA);
  });

  it('a connect flow that answers { channel, message } (interceptor)', async () => {
    const out = (await lastValueFrom(
      new PublicChannelsInterceptor().intercept({} as ExecutionContext, {
        handle: () => of({ channel: secretChannel(), message: 'connected' }),
      }),
    )) as any;
    expect(out).toEqual({
      channel: expect.objectContaining({ metadata: SAFE_METADATA }),
      message: 'connected',
    });
  });

  it('the hub PATCH .../settings (MEMBER)', async () => {
    const hub: any = Object.create(ChannelHubController.prototype);
    hub.settings = { update: jest.fn(async () => secretChannel()) };
    const body = (await asRole(
      'MEMBER',
      ChannelHubController,
      'updateSettings',
      () => hub.updateSettings(WS, 7, { nickname: 'n' }),
    )) as any;
    expect(body.metadata).toEqual(SAFE_METADATA);
  });

  it('the channel page GET .../page (GUEST)', async () => {
    const page: any = Object.create(ChannelPageController.prototype);
    page.page = {
      getPage: jest.fn(async () => ({
        channel: {
          ...secretChannel(),
          refresh: { nextAllowedAt: '2026-12-11T10:00:00.000Z' },
        },
        kpis: [],
      })),
    };
    const body = (await asRole('GUEST', ChannelPageController, 'getPage', () =>
      page.getPage(WS, 7, { userId: 'u1' }),
    )) as any;
    expect(body.channel.metadata).toEqual(SAFE_METADATA);
    // The refresh cooldown the settings tab reads survives.
    expect(body.channel.refresh).toEqual({
      nextAllowedAt: '2026-12-11T10:00:00.000Z',
    });
  });
});
