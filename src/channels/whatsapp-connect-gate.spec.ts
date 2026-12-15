/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- the controller is built with Object.create and its collaborators are set by name */
import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ChannelsController } from './channels.controller';
import { WHATSAPP_COMING_SOON_CODE, WhatsAppLaunch } from './whatsapp-launch';

/**
 * Two layers, because there are two kinds of WhatsApp connect entry point.
 *
 * 1. The two DEDICATED routes (`whatsapp/connect`, `whatsapp/embedded-signup`)
 *    carry `WhatsAppLaunchGuard`. Source-level, like
 *    `src/billing/plan/gated-controllers.spec.ts`: booting `ChannelsController`
 *    would need the whole channels graph, and what can silently break is the
 *    wiring -- a guard missing, or listed BEFORE `JwtAuthGuard` so `req.user`
 *    is still empty when it runs.
 * 2. The GENERIC routes (`oauth/initiate`, `complete-oauth`, `reconnect`) take
 *    the platform from the request, so a guard would close every platform. They
 *    check inside the handler instead; that is behavioural, below.
 */
const src = readFileSync(join(__dirname, 'channels.controller.ts'), 'utf8');

const DEDICATED = [
  'workspaces/:workspaceId/whatsapp/connect',
  'workspaces/:workspaceId/whatsapp/embedded-signup',
];

function guardsOf(route: string): string {
  const at = src.indexOf(`@Post('${route}')`);
  expect(at).toBeGreaterThan(-1);
  return /@UseGuards\(([^)]*)\)/.exec(src.slice(at, at + 400))?.[1] ?? '';
}

describe('WhatsApp connect gate (dedicated routes, source level)', () => {
  it.each(DEDICATED)(
    '%s is behind WhatsAppLaunchGuard, after JwtAuthGuard',
    (route) => {
      const g = guardsOf(route);
      expect(g).toContain('WhatsAppLaunchGuard');
      expect(g).toContain('JwtAuthGuard');
      expect(g.indexOf('JwtAuthGuard')).toBeLessThan(
        g.indexOf('WhatsAppLaunchGuard'),
      );
    },
  );

  it('no other @UseGuards list carries WhatsAppLaunchGuard', () => {
    // Every list that names it must sit on one of the two dedicated routes;
    // a generic route carrying it would close every platform.
    const owners = [...src.matchAll(/@UseGuards\(([^)]*)\)/g)]
      .filter((m) => m[1].includes('WhatsAppLaunchGuard'))
      .map((m) => {
        const before = src.slice(Math.max(0, m.index - 400), m.index);
        const routes = [...before.matchAll(/@Post\('([^']+)'\)/g)];
        return routes.length ? routes[routes.length - 1][1] : null;
      });
    expect(owners.sort()).toEqual([...DEDICATED].sort());
  });

  it('embedded-signup-config stays open', () => {
    const from = src.indexOf("@Get('whatsapp/embedded-signup-config')");
    expect(from).toBeGreaterThan(-1);
    const to = src.indexOf('getWhatsAppEmbeddedSignupConfig');
    expect(to).toBeGreaterThan(from);
    expect(src.slice(from, to)).not.toContain('WhatsAppLaunchGuard');
  });

  it('no webhook route is gated', () => {
    expect(
      readFileSync(join(__dirname, 'webhooks.controller.ts'), 'utf8'),
    ).not.toContain('WhatsAppLaunchGuard');
  });
});

describe('WhatsApp connect gate (generic routes, behavioural)', () => {
  const WS = '11111111-1111-4111-8111-111111111111';
  const saved = {
    enabled: process.env.WHATSAPP_ENABLED,
    testers: process.env.WHATSAPP_TESTER_EMAILS,
  };
  const TESTER = { userId: 'u-t', email: 'tester@b.test' };
  const STRANGER = { userId: 'u-s', email: 'stranger@b.test' };

  beforeEach(() => {
    delete process.env.WHATSAPP_ENABLED;
    process.env.WHATSAPP_TESTER_EMAILS = 'Tester@B.test';
  });
  afterEach(() => {
    if (saved.enabled === undefined) delete process.env.WHATSAPP_ENABLED;
    else process.env.WHATSAPP_ENABLED = saved.enabled;
    if (saved.testers === undefined) delete process.env.WHATSAPP_TESTER_EMAILS;
    else process.env.WHATSAPP_TESTER_EMAILS = saved.testers;
  });

  /**
   * No HTTP path is reachable: `oauthService` and `channelService` are plain
   * stubs, so there is no `fetch` (global or undici) to stub here.
   */
  function build(channelPlatform = 'whatsapp') {
    const initiateOAuth = jest
      .fn()
      .mockResolvedValue({ authorizationUrl: 'https://x.test/auth' });
    const createChannel = jest.fn().mockResolvedValue({ id: 1 });
    const getChannelById = jest
      .fn()
      .mockResolvedValue({ id: 7, platform: channelPlatform });
    const c: any = Object.create(ChannelsController.prototype);
    c.oauthService = { initiateOAuth };
    c.channelService = { createChannel, getChannelById };
    c.whatsAppLaunch = new WhatsAppLaunch({
      get: (k: string) => process.env[k],
    } as unknown as ConfigService);
    return { c, initiateOAuth, createChannel, getChannelById };
  }

  async function refusal(p: Promise<unknown>) {
    const err = await p.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      statusCode: 403,
      code: WHATSAPP_COMING_SOON_CODE,
    });
  }

  const channelDto = (platform: string) => ({
    platform,
    accountType: 'business',
    accountId: 'a-1',
    accountName: 'n',
    accessToken: 't',
  });

  describe('POST oauth/initiate', () => {
    it('refuses a non-tester asking for whatsapp, before any state is stored', async () => {
      const { c, initiateOAuth } = build();
      await refusal(c.initiateOAuth(WS, STRANGER, { platform: 'whatsapp' }));
      expect(initiateOAuth).not.toHaveBeenCalled();
    });

    it('lets a tester through', async () => {
      const { c, initiateOAuth } = build();
      await c.initiateOAuth(WS, TESTER, { platform: 'whatsapp' });
      expect(initiateOAuth).toHaveBeenCalledTimes(1);
    });

    it('lets everyone through once WHATSAPP_ENABLED is "true"', async () => {
      process.env.WHATSAPP_ENABLED = 'true';
      const { c, initiateOAuth } = build();
      await c.initiateOAuth(WS, STRANGER, { platform: 'whatsapp' });
      expect(initiateOAuth).toHaveBeenCalledTimes(1);
    });

    it('never touches another platform', async () => {
      const { c, initiateOAuth } = build();
      await c.initiateOAuth(WS, STRANGER, { platform: 'linkedin' });
      expect(initiateOAuth).toHaveBeenCalledTimes(1);
    });
  });

  describe('POST complete-oauth', () => {
    it('refuses a non-tester creating a whatsapp channel', async () => {
      const { c, createChannel } = build();
      await refusal(c.completeOAuth(WS, STRANGER, channelDto('whatsapp')));
      expect(createChannel).not.toHaveBeenCalled();
    });

    it('lets a tester through', async () => {
      const { c, createChannel } = build();
      await c.completeOAuth(WS, TESTER, channelDto('whatsapp'));
      expect(createChannel).toHaveBeenCalledTimes(1);
    });

    it('never touches another platform', async () => {
      const { c, createChannel } = build();
      await c.completeOAuth(WS, STRANGER, channelDto('linkedin'));
      expect(createChannel).toHaveBeenCalledTimes(1);
    });
  });

  describe('POST :channelId/reconnect', () => {
    it('refuses a non-tester reconnecting a whatsapp channel', async () => {
      const { c, initiateOAuth } = build('whatsapp');
      await refusal(c.reconnectChannel(WS, '7', STRANGER));
      expect(initiateOAuth).not.toHaveBeenCalled();
    });

    it('lets a tester through', async () => {
      const { c, initiateOAuth } = build('whatsapp');
      await c.reconnectChannel(WS, '7', TESTER);
      expect(initiateOAuth).toHaveBeenCalledTimes(1);
    });

    it("never touches another platform's channel", async () => {
      const { c, initiateOAuth } = build('linkedin');
      await c.reconnectChannel(WS, '7', STRANGER);
      expect(initiateOAuth).toHaveBeenCalledTimes(1);
    });
  });
});
