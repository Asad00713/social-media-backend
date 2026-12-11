/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/require-await -- test doubles are loosely typed */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { WorkspaceRoleService } from '../workspace-members/workspace-role.service';
import { ChannelHubController } from './channel-hub.controller';
import { ChannelPageController } from './channel-page/channel-page.controller';
import { ChannelPageService } from './channel-page/services/channel-page.service';
import { ChannelPostsService } from './channel-page/services/channel-posts.service';
import { ChannelPauseService } from './services/channel-pause.service';
import { ChannelSettingsService } from './services/channel-settings.service';
import { ChannelSummaryService } from './services/channel-summary.service';
import { NetworkRequestsService } from './services/network-requests.service';

/**
 * The whole Nest pipeline - guards, the interceptor, JSON - for the channel
 * page and the hub: what a client really receives carries no secret from a
 * channel's metadata, whatever its role.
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
  tokenExpiresAt: '2026-12-31T00:00:00.000Z',
  isTokenExpired: false,
  hasRefreshToken: true,
  refreshTokenExpiresInDays: 30,
});

const SAFE_METADATA = {
  nested: {},
  instanceUrl: 'https://mastodon.social',
  pageId: 'p1',
};

describe('channel page and hub over HTTP', () => {
  let app: INestApplication<App>;
  const roles = { getRole: jest.fn(), isPlatformSuperAdmin: jest.fn() };
  const page = {
    getPage: jest.fn(async () => ({
      channel: {
        ...secretChannel(),
        refresh: { nextAllowedAt: '2026-12-11T10:00:00.000Z' },
      },
      kpis: [],
    })),
  };
  const settings = { update: jest.fn(async () => secretChannel()) };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ChannelHubController, ChannelPageController],
      providers: [
        WorkspaceRoleGuard,
        { provide: WorkspaceRoleService, useValue: roles },
        { provide: ChannelPageService, useValue: page },
        { provide: ChannelPostsService, useValue: {} },
        { provide: ChannelSettingsService, useValue: settings },
        { provide: ChannelSummaryService, useValue: {} },
        { provide: ChannelPauseService, useValue: {} },
        { provide: NetworkRequestsService, useValue: {} },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: {
          switchToHttp: () => { getRequest: () => { user?: unknown } };
        }) => {
          ctx.switchToHttp().getRequest().user = { userId: 'user-1' };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    roles.isPlatformSuperAdmin.mockResolvedValue(false);
  });

  it.each(['GUEST', 'MEMBER', 'OWNER'])(
    'GET .../:channelId/page as %s: no secrets; safe keys, expiry and refresh kept',
    async (role) => {
      roles.getRole.mockResolvedValue(role);
      const res = await request(app.getHttpServer())
        .get(`/channels/workspaces/${WS}/7/page`)
        .expect(200);
      expect(res.body.channel.metadata).toEqual(SAFE_METADATA);
      expect(res.body.channel).toMatchObject({
        tokenExpiresAt: '2026-12-31T00:00:00.000Z',
        isTokenExpired: false,
        hasRefreshToken: true,
        refreshTokenExpiresInDays: 30,
        refresh: { nextAllowedAt: '2026-12-11T10:00:00.000Z' },
      });
      expect(JSON.stringify(res.body)).not.toMatch(/"(tok|sec|at|rt|cs)"/);
    },
  );

  it.each(['MEMBER', 'OWNER'])(
    'PATCH .../:channelId/settings as %s answers with the public channel',
    async (role) => {
      roles.getRole.mockResolvedValue(role);
      const res = await request(app.getHttpServer())
        .patch(`/channels/workspaces/${WS}/7/settings`)
        .send({ nickname: 'Acme HQ' })
        .expect(200);
      expect(res.body.metadata).toEqual(SAFE_METADATA);
    },
  );
});
