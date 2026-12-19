import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PlanFeatureGuard } from '../../billing/plan/plan-feature.guard';
import { REQUIRES_FEATURE } from '../../billing/plan/requires-feature.decorator';
import {
  WhatsAppLaunchGuard,
  whatsAppComingSoon,
} from '../../channels/whatsapp-launch';
import { REQUIRE_CAPABILITY } from '../../workspace-members/require-capability.decorator';
import { WorkspaceRoleGuard } from '../../workspace-members/workspace-role.guard';
import { WorkspaceRoleService } from '../../workspace-members/workspace-role.service';
import { WhatsAppNewMessageController } from './whatsapp-new-message.controller';
import { WhatsAppNewMessageService } from './whatsapp-new-message.service';

// Nothing here reaches the network (the service is a mock). Both fetches are
// stubbed anyway so a stray import that tries fails loudly.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));
const mockFetchCalls = { n: 0 };
const originalFetch = global.fetch;
beforeAll(() => {
  global.fetch = (() => {
    mockFetchCalls.n++;
    return Promise.reject(new Error('fetch is stubbed in this spec'));
  }) as never;
});
afterEach(() => {
  expect(mockUndiciCalls.n).toBe(0);
  expect(mockFetchCalls.n).toBe(0);
});
afterAll(() => {
  global.fetch = originalFetch;
});

const WS = '11111111-1111-4111-8111-111111111111';
const BASE = `/inbox/workspaces/${WS}/whatsapp`;
const PHONE = '+923001234567';

describe('WhatsAppNewMessageController', () => {
  let app: INestApplication<App>;
  const roles = { getRole: jest.fn(), isPlatformSuperAdmin: jest.fn() };
  const svc = {
    resolve: jest.fn(),
    recordConsent: jest.fn(),
    contacts: jest.fn(),
    health: jest.fn(),
  };
  // The launch guard is overridden; this flag closes it for one case.
  const launch = { open: true };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [WhatsAppNewMessageController],
      providers: [
        WorkspaceRoleGuard,
        { provide: WorkspaceRoleService, useValue: roles },
        { provide: WhatsAppNewMessageService, useValue: svc },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: {
          switchToHttp: () => { getRequest: () => { user?: unknown } };
        }) => {
          ctx.switchToHttp().getRequest().user = {
            userId: 'user-1',
            email: 'tester@example.com',
          };
          return true;
        },
      })
      .overrideGuard(WhatsAppLaunchGuard)
      .useValue({
        canActivate: () => {
          if (!launch.open) throw whatsAppComingSoon();
          return true;
        },
      })
      .overrideGuard(PlanFeatureGuard)
      .useValue({ canActivate: () => true })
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
    jest.clearAllMocks();
    mockUndiciCalls.n = 0;
    mockFetchCalls.n = 0;
    launch.open = true;
    roles.getRole.mockResolvedValue('MEMBER');
    roles.isPlatformSuperAdmin.mockResolvedValue(false);
    svc.resolve.mockResolvedValue({ threadKey: '7:1010:923001234567' });
    svc.recordConsent.mockResolvedValue({
      at: '2026-12-19T10:00:00.000Z',
      byUserId: 'user-1',
    });
    svc.contacts.mockResolvedValue({ items: [] });
    svc.health.mockResolvedValue({ limitAvailable: true });
  });

  const body = { channelId: 7, phone: PHONE };
  const consentBody = { ...body, agreed: true };
  const calls: [string, () => request.Test][] = [
    [
      'resolve',
      () => request(app.getHttpServer()).post(`${BASE}/new-message/resolve`),
    ],
    [
      'consent',
      () => request(app.getHttpServer()).post(`${BASE}/new-message/consent`),
    ],
    [
      'contacts',
      () => request(app.getHttpServer()).get(`${BASE}/channels/7/contacts`),
    ],
    [
      'messaging-health',
      () =>
        request(app.getHttpServer()).get(`${BASE}/channels/7/messaging-health`),
    ],
  ];
  const anyServiceCall = () =>
    Object.values(svc).some((fn) => fn.mock.calls.length > 0);

  it('requires inbox:reply on every handler, behind the plan gate and the launch guard, in order', () => {
    const proto = WhatsAppNewMessageController.prototype;
    for (const name of ['resolve', 'consent', 'contacts', 'health'] as const) {
      expect(
        Reflect.getMetadata(
          REQUIRE_CAPABILITY,
          // eslint-disable-next-line @typescript-eslint/unbound-method
          proto[name],
        ),
      ).toBe('inbox:reply');
    }
    expect(
      Reflect.getMetadata(REQUIRES_FEATURE, WhatsAppNewMessageController),
    ).toBe('inbox:use');
    expect(
      Reflect.getMetadata('__guards__', WhatsAppNewMessageController),
    ).toEqual([
      JwtAuthGuard,
      WhatsAppLaunchGuard,
      WorkspaceRoleGuard,
      PlanFeatureGuard,
    ]);
  });

  it('resolve passes the workspace and the typed target to the service', async () => {
    const res = await request(app.getHttpServer())
      .post(`${BASE}/new-message/resolve`)
      .send(body)
      .expect(200);
    expect(res.body).toEqual({ threadKey: '7:1010:923001234567' });
    expect(svc.resolve).toHaveBeenCalledWith(WS, {
      channelId: 7,
      phone: PHONE,
    });
  });

  it('consent passes the current user and wraps the result', async () => {
    const res = await request(app.getHttpServer())
      .post(`${BASE}/new-message/consent`)
      .send(consentBody)
      .expect(200);
    expect(res.body).toEqual({
      consent: { at: '2026-12-19T10:00:00.000Z', byUserId: 'user-1' },
    });
    expect(svc.recordConsent).toHaveBeenCalledWith(WS, 'user-1', {
      channelId: 7,
      phone: PHONE,
    });
  });

  it('contacts and messaging-health read the channel from the path', async () => {
    await request(app.getHttpServer())
      .get(`${BASE}/channels/7/contacts?q=amy`)
      .expect(200);
    expect(svc.contacts).toHaveBeenCalledWith(WS, 7, 'amy');
    const res = await request(app.getHttpServer())
      .get(`${BASE}/channels/7/messaging-health`)
      .expect(200);
    expect(res.body).toEqual({ limitAvailable: true });
    expect(svc.health).toHaveBeenCalledWith(WS, 7);
  });

  it('refuses an extra field on resolve', async () => {
    await request(app.getHttpServer())
      .post(`${BASE}/new-message/resolve`)
      .send({ ...body, name: 'Amy' })
      .expect(400);
    expect(svc.resolve).not.toHaveBeenCalled();
  });

  it('refuses a phone longer than 32 characters', async () => {
    await request(app.getHttpServer())
      .post(`${BASE}/new-message/resolve`)
      .send({ ...body, phone: '+'.padEnd(33, '1') })
      .expect(400);
    expect(svc.resolve).not.toHaveBeenCalled();
  });

  it('refuses a phone that is not a string', async () => {
    await request(app.getHttpServer())
      .post(`${BASE}/new-message/resolve`)
      .send({ ...body, phone: 123 })
      .expect(400);
    expect(svc.resolve).not.toHaveBeenCalled();
  });

  it('refuses a channel id that is not a positive integer', async () => {
    for (const channelId of [0, '7', 1.5]) {
      await request(app.getHttpServer())
        .post(`${BASE}/new-message/resolve`)
        .send({ ...body, channelId })
        .expect(400);
    }
    expect(svc.resolve).not.toHaveBeenCalled();
  });

  it('consent needs agreed: true', async () => {
    for (const agreed of [false, undefined, 'true']) {
      await request(app.getHttpServer())
        .post(`${BASE}/new-message/consent`)
        .send({ ...body, agreed })
        .expect(400);
    }
    expect(svc.recordConsent).not.toHaveBeenCalled();
  });

  it('refuses a contacts search longer than 64 characters', async () => {
    await request(app.getHttpServer())
      .get(`${BASE}/channels/7/contacts?q=${'a'.repeat(65)}`)
      .expect(400);
    expect(svc.contacts).not.toHaveBeenCalled();
  });

  it('a channel id or workspace id that is not valid never reaches the service', async () => {
    await request(app.getHttpServer())
      .get(`${BASE}/channels/abc/messaging-health`)
      .expect(400);
    await request(app.getHttpServer())
      .get('/inbox/workspaces/nope/whatsapp/channels/7/contacts')
      .expect(400);
    expect(anyServiceCall()).toBe(false);
  });

  it.each(calls.map(([n]) => n))(
    'a GUEST is 403 on %s and nothing is called',
    async (name) => {
      roles.getRole.mockResolvedValue('GUEST');
      const make = calls.find(([n]) => n === name)![1];
      const req = make();
      await (
        name === 'consent'
          ? req.send(consentBody)
          : name === 'resolve'
            ? req.send(body)
            : req
      ).expect(403);
      expect(anyServiceCall()).toBe(false);
    },
  );

  it.each(calls.map(([n]) => n))(
    'a non-tester is 403 WHATSAPP_COMING_SOON on %s',
    async (name) => {
      launch.open = false;
      const make = calls.find(([n]) => n === name)![1];
      const req = make();
      const res = await (
        name === 'consent'
          ? req.send(consentBody)
          : name === 'resolve'
            ? req.send(body)
            : req
      ).expect(403);
      expect(res.body).toMatchObject({
        statusCode: 403,
        code: 'WHATSAPP_COMING_SOON',
        message: 'WhatsApp is coming soon.',
      });
      expect(anyServiceCall()).toBe(false);
    },
  );
});
