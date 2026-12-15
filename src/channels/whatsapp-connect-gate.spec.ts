/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- the controller is built with Object.create and its collaborators are set by name */
import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ChannelsController } from './channels.controller';

/**
 * Two layers, because there are two kinds of WhatsApp connect entry point.
 *
 * 1. The two DEDICATED routes (`whatsapp/connect`, `whatsapp/embedded-signup`)
 *    carry `WhatsAppLaunchGuard`. Source-level, like
 *    `src/billing/plan/gated-controllers.spec.ts`: booting `ChannelsController`
 *    would need the whole channels graph, and what can silently break is the
 *    wiring -- a guard missing, or listed BEFORE `JwtAuthGuard` so `req.user`
 *    is still empty when it runs.
 * 2. The GENERIC routes (`oauth/initiate`, `complete-oauth`, `reconnect`)
 *    take the platform from the request, so a guard would close every
 *    platform. They refuse WhatsApp for everyone inside the handler instead
 *    (400 WHATSAPP_CONNECT_ROUTE); that is behavioural, below.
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

describe('WhatsApp on the generic OAuth routes (behavioural)', () => {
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
    return { c, initiateOAuth, createChannel, getChannelById };
  }

  /** WhatsApp is refused for EVERYONE: one 400, its own code, no launch switch. */
  async function refusal(p: Promise<unknown>) {
    const err = await p.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toEqual({
      statusCode: 400,
      error: 'Bad Request',
      code: 'WHATSAPP_CONNECT_ROUTE',
      message: 'Connect WhatsApp from Channels.',
    });
  }

  const WHO: Array<[string, { userId: string; email: string }, string?]> = [
    ['a tester', TESTER, undefined],
    ['a non-tester', STRANGER, undefined],
    ['anyone when WHATSAPP_ENABLED=true', STRANGER, 'true'],
  ];

  describe('POST oauth/initiate', () => {
    it.each(WHO)(
      'refuses %s, before any state is stored',
      async (_n, user, enabled) => {
        if (enabled) process.env.WHATSAPP_ENABLED = enabled;
        const { c, initiateOAuth } = build();
        await refusal(c.initiateOAuth(WS, user, { platform: 'whatsapp' }));
        expect(initiateOAuth).not.toHaveBeenCalled();
      },
    );

    it('leaves another platform unchanged', async () => {
      const { c, initiateOAuth } = build();
      await c.initiateOAuth(WS, STRANGER, { platform: 'linkedin' });
      expect(initiateOAuth).toHaveBeenCalledTimes(1);
    });
  });

  describe('POST :channelId/reconnect', () => {
    it.each(WHO)(
      'refuses %s reconnecting a whatsapp channel',
      async (_n, user, enabled) => {
        if (enabled) process.env.WHATSAPP_ENABLED = enabled;
        const { c, initiateOAuth } = build('whatsapp');
        await refusal(c.reconnectChannel(WS, '7', user));
        expect(initiateOAuth).not.toHaveBeenCalled();
      },
    );

    it("leaves another platform's channel unchanged", async () => {
      const { c, initiateOAuth } = build('linkedin');
      await c.reconnectChannel(WS, '7', STRANGER);
      expect(initiateOAuth).toHaveBeenCalledTimes(1);
    });
  });

  describe('POST complete-oauth', () => {
    it.each(WHO)('refuses %s', async (_n, user, enabled) => {
      if (enabled) process.env.WHATSAPP_ENABLED = enabled;
      const { c, createChannel } = build();
      await refusal(c.completeOAuth(WS, user, { platform: 'whatsapp' }));
      expect(createChannel).not.toHaveBeenCalled();
    });
  });
});
