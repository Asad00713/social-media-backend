import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';

import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlanFeatureGuard } from '../billing/plan/plan-feature.guard';
import { REQUIRES_FEATURE } from '../billing/plan/requires-feature.decorator';
import {
  WhatsAppLaunchGuard,
  whatsAppComingSoon,
} from '../channels/whatsapp-launch';
import { REQUIRE_CAPABILITY } from '../workspace-members/require-capability.decorator';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { WorkspaceRoleService } from '../workspace-members/workspace-role.service';
import { WhatsAppTemplatesController } from './whatsapp-templates.controller';
import { WhatsAppTemplatesService } from './whatsapp-templates.service';
import { TemplateTestSendService } from './services/template-test-send.service';
import { TemplateDraftsService } from './template-drafts.service';
import { TemplateNamesService } from './template-names.service';
import { TemplateReadService } from './template-read.service';
import { TemplateSyncService } from './template-sync.service';
import { templateError } from './whatsapp-template-errors';

// Nothing here reaches the network (the services are mocks). Both fetches are
// stubbed anyway so a stray import that tries fails loudly.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));
// Counted outside jest's mock state: beforeEach's clearAllMocks would wipe it.
const mockFetchCalls = { n: 0 };
const originalFetch = global.fetch;
beforeAll(() => {
  global.fetch = (() => {
    mockFetchCalls.n++;
    return Promise.reject(new Error('fetch is stubbed in this spec'));
  }) as never;
});
afterAll(() => {
  global.fetch = originalFetch;
});

const WS = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';
const BASE = `/workspaces/${WS}/whatsapp-templates`;

type Handler =
  | 'accounts'
  | 'nameAvailability'
  | 'list'
  | 'sync'
  | 'get'
  | 'remove'
  | 'createDraft'
  | 'updateDraft'
  | 'sendTest';

describe('WhatsAppTemplatesController', () => {
  let app: INestApplication<App>;
  const roles = { getRole: jest.fn(), isPlatformSuperAdmin: jest.fn() };
  const service = { deleteTemplate: jest.fn() };
  const templateSync = { syncWorkspace: jest.fn() };
  const reads = {
    listAccounts: jest.fn(),
    listGroups: jest.fn(),
    getGroup: jest.fn(),
  };
  const names = { check: jest.fn() };
  const drafts = { create: jest.fn(), update: jest.fn() };
  const testSend = { send: jest.fn() };
  // The launch guard is overridden; this flag closes it for one case.
  const launch = { open: true };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [WhatsAppTemplatesController],
      providers: [
        WorkspaceRoleGuard,
        { provide: WorkspaceRoleService, useValue: roles },
        { provide: WhatsAppTemplatesService, useValue: service },
        { provide: TemplateSyncService, useValue: templateSync },
        { provide: TemplateReadService, useValue: reads },
        { provide: TemplateNamesService, useValue: names },
        { provide: TemplateDraftsService, useValue: drafts },
        { provide: TemplateTestSendService, useValue: testSend },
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
    // The production pipe (main.ts).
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
    launch.open = true;
    roles.getRole.mockResolvedValue('GUEST');
    roles.isPlatformSuperAdmin.mockResolvedValue(false);
    reads.listAccounts.mockResolvedValue({ accounts: [] });
    reads.listGroups.mockResolvedValue({ wabaId: null, groups: [] });
    reads.getGroup.mockResolvedValue({ key: 'waba-1:weekend_box' });
    names.check.mockResolvedValue({ name: 'x', state: 'available' });
    service.deleteTemplate.mockResolvedValue(undefined);
    templateSync.syncWorkspace.mockResolvedValue({ synced: 1 });
    drafts.create.mockResolvedValue({
      id: ID,
      status: 'DRAFT',
      draftVersion: 0,
    });
    testSend.send.mockResolvedValue({ messageId: 'wamid.1' });
    drafts.update.mockResolvedValue({
      draftVersion: 4,
      lastEditedAt: '2026-12-15T10:00:00.000Z',
    });
  });

  const capabilityOf = (name: Handler) =>
    Reflect.getMetadata(
      REQUIRE_CAPABILITY,
      WhatsAppTemplatesController.prototype[name],
    ) as string | undefined;

  it.each([
    ['accounts', 'inbox:view'],
    ['list', 'inbox:view'],
    ['get', 'inbox:view'],
    ['sync', 'inbox:reply'],
    ['nameAvailability', 'channels:manage'],
    ['remove', 'channels:manage'],
    ['createDraft', 'channels:manage'],
    ['updateDraft', 'channels:manage'],
    ['sendTest', 'inbox:reply'],
  ] as const)('%s requires %s', (m, cap) => {
    expect(capabilityOf(m)).toBe(cap);
  });

  it('is behind the plan gate inbox:use and the WhatsApp launch guard, in order', () => {
    expect(
      Reflect.getMetadata(REQUIRES_FEATURE, WhatsAppTemplatesController),
    ).toBe('inbox:use');
    expect(
      Reflect.getMetadata('__guards__', WhatsAppTemplatesController),
    ).toEqual([
      JwtAuthGuard,
      WhatsAppLaunchGuard,
      WorkspaceRoleGuard,
      PlanFeatureGuard,
    ]);
  });

  it('the launch guard 403 passes through untouched', async () => {
    launch.open = false;
    const res = await request(app.getHttpServer()).get(BASE).expect(403);
    expect(res.body).toMatchObject({
      statusCode: 403,
      code: 'WHATSAPP_COMING_SOON',
      message: 'WhatsApp is coming soon.',
    });
    expect(reads.listGroups).not.toHaveBeenCalled();
  });

  // ------------------------------------------------------------------ :id

  it('a non-uuid :id is 404 TEMPLATE_NOT_FOUND', async () => {
    const res = await request(app.getHttpServer())
      .get(`${BASE}/abc`)
      .expect(404);
    expect(res.body).toMatchObject({
      statusCode: 404,
      code: 'TEMPLATE_NOT_FOUND',
      message: 'This template no longer exists.',
    });
    expect(reads.getGroup).not.toHaveBeenCalled();
  });

  it('a non-uuid :id on delete is 404 TEMPLATE_NOT_FOUND too', async () => {
    roles.getRole.mockResolvedValue('MEMBER');
    const res = await request(app.getHttpServer())
      .delete(`${BASE}/abc`)
      .expect(404);
    expect(res.body.code).toBe('TEMPLATE_NOT_FOUND');
    expect(service.deleteTemplate).not.toHaveBeenCalled();
  });

  it('a row of another workspace is 404 TEMPLATE_NOT_FOUND, never 403', async () => {
    reads.getGroup.mockRejectedValue(templateError('TEMPLATE_NOT_FOUND'));
    const res = await request(app.getHttpServer())
      .get(`${BASE}/${ID}`)
      .expect(404);
    expect(res.body).toEqual({
      statusCode: 404,
      code: 'TEMPLATE_NOT_FOUND',
      message: 'This template no longer exists.',
    });
  });

  it('GET :id reads the group with the viewer of the caller’s role', async () => {
    await request(app.getHttpServer()).get(`${BASE}/${ID}`).expect(200);
    expect(reads.getGroup).toHaveBeenCalledWith(WS, ID, { canManage: false });

    roles.getRole.mockResolvedValue('MEMBER');
    await request(app.getHttpServer()).get(`${BASE}/${ID}`).expect(200);
    expect(reads.getGroup).toHaveBeenLastCalledWith(WS, ID, {
      canManage: true,
    });
  });

  it('GET accounts is not swallowed by :id', async () => {
    await request(app.getHttpServer())
      .get(`${BASE}/accounts`)
      .expect(200, { accounts: [] });
    expect(reads.listAccounts).toHaveBeenCalledWith(WS);
    expect(reads.getGroup).not.toHaveBeenCalled();
  });

  it('GET name-availability is not swallowed by :id', async () => {
    roles.getRole.mockResolvedValue('MEMBER');
    await request(app.getHttpServer())
      .get(`${BASE}/name-availability`)
      .query({ wabaId: 'waba-1', name: 'weekend_box', language: 'en_US' })
      .expect(200);
    expect(names.check).toHaveBeenCalledWith(
      WS,
      expect.objectContaining({
        wabaId: 'waba-1',
        name: 'weekend_box',
        language: 'en_US',
      }),
    );
    expect(reads.getGroup).not.toHaveBeenCalled();
  });

  // ----------------------------------------------------------------- list

  it('a class-validator failure is 422 VALIDATION_FAILED', async () => {
    const res = await request(app.getHttpServer())
      .get(BASE)
      .query({ sort: 'oldest' })
      .expect(422);
    expect(res.body).toMatchObject({
      statusCode: 422,
      code: 'VALIDATION_FAILED',
      message: 'Fix the marked fields, then try again.',
    });
    expect(res.body.details.issues[0]).toMatchObject({
      path: '',
      rule: 'shape',
    });
    expect(reads.listGroups).not.toHaveBeenCalled();
  });

  it('repeated status keys reach the service as an array; one key as a one-item array; a comma list is 422', async () => {
    await request(app.getHttpServer())
      .get(`${BASE}?status=active&status=paused`)
      .expect(200);
    expect(reads.listGroups.mock.calls[0][1].status).toEqual([
      'active',
      'paused',
    ]);

    await request(app.getHttpServer()).get(`${BASE}?status=active`).expect(200);
    expect(reads.listGroups.mock.calls[1][1].status).toEqual(['active']);

    const res = await request(app.getHttpServer())
      .get(`${BASE}?status=active,paused`)
      .expect(422);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(reads.listGroups).toHaveBeenCalledTimes(2);
  });

  it('category and language are repeatable too; an unknown category or a q over 200 characters is 422', async () => {
    await request(app.getHttpServer())
      .get(
        `${BASE}?category=MARKETING&category=UTILITY&language=en_US&q=box&sort=name&wabaId=waba-1`,
      )
      .expect(200);
    expect(reads.listGroups.mock.calls[0][1]).toEqual({
      wabaId: 'waba-1',
      category: ['MARKETING', 'UTILITY'],
      language: ['en_US'],
      q: 'box',
      sort: 'name',
    });

    await request(app.getHttpServer())
      .get(BASE)
      .query({ category: 'PROMO' })
      .expect(422);
    await request(app.getHttpServer())
      .get(BASE)
      .query({ q: 'x'.repeat(201) })
      .expect(422);
    expect(reads.listGroups).toHaveBeenCalledTimes(1);
  });

  it('language filter values reach the service in Meta’s form (en-US → en_US)', async () => {
    await request(app.getHttpServer())
      .get(`${BASE}?language=en-US&language=pt_BR&language=ar`)
      .expect(200);
    expect(reads.listGroups.mock.calls[0][1].language).toEqual([
      'en_US',
      'pt_BR',
      'ar',
    ]);

    await request(app.getHttpServer())
      .get(`${BASE}?language=zh-HK`)
      .expect(200);
    expect(reads.listGroups.mock.calls[1][1].language).toEqual(['zh_HK']);
  });

  it('GUEST can list but not check a name', async () => {
    await request(app.getHttpServer()).get(BASE).expect(200);
    expect(reads.listGroups).toHaveBeenCalledWith(WS, expect.any(Object), {
      canManage: false,
    });

    await request(app.getHttpServer())
      .get(`${BASE}/name-availability`)
      .query({ wabaId: 'waba-1', name: 'weekend_box', language: 'en_US' })
      .expect(403);
    expect(names.check).not.toHaveBeenCalled();
  });

  it('a platform super admin manages', async () => {
    roles.getRole.mockResolvedValue(null);
    roles.isPlatformSuperAdmin.mockResolvedValue(true);
    await request(app.getHttpServer()).get(BASE).expect(200);
    expect(reads.listGroups).toHaveBeenCalledWith(WS, expect.any(Object), {
      canManage: true,
    });
  });

  // ----------------------------------------------------------------- sync

  const sync = () => request(app.getHttpServer()).post(`${BASE}/sync`);

  it('refuses a GUEST a forced sync and never calls Meta', async () => {
    await sync().expect(403);
    expect(templateSync.syncWorkspace).not.toHaveBeenCalled();
  });

  it('lets a MEMBER force a sync of every WABA', async () => {
    roles.getRole.mockResolvedValue('MEMBER');
    await sync().expect(200, { synced: 1 });
    expect(templateSync.syncWorkspace).toHaveBeenCalledWith(WS, {
      force: true,
    });
  });

  // --------------------------------------------------------------- drafts

  const SPEC = {
    version: 1,
    category: 'MARKETING',
    type: 'DEFAULT',
    parameterFormat: 'POSITIONAL',
    header: null,
    body: { text: 'Hi' },
    footer: null,
    buttons: [],
    variables: [],
    carousel: null,
    catalog: null,
    callPermission: false,
    otp: null,
    ttlSeconds: null,
    categoryHintDismissedFor: null,
  };
  const createBody = {
    wabaId: 'waba-1',
    title: '',
    name: '',
    language: 'en_US',
    spec: SPEC,
  };

  it('POST drafts is 201 with the new row, as the caller', async () => {
    roles.getRole.mockResolvedValue('MEMBER');
    const res = await request(app.getHttpServer())
      .post(`${BASE}/drafts`)
      .send(createBody)
      .expect(201);
    expect(res.body).toEqual({ id: ID, status: 'DRAFT', draftVersion: 0 });
    expect(drafts.create).toHaveBeenCalledWith(
      WS,
      'user-1',
      expect.objectContaining({ wabaId: 'waba-1', name: '', title: '' }),
      { canManage: true },
    );
    expect(reads.getGroup).not.toHaveBeenCalled();
  });

  it('POST drafts normalises en-US to en_US and refuses a bad origin kind', async () => {
    roles.getRole.mockResolvedValue('MEMBER');
    await request(app.getHttpServer())
      .post(`${BASE}/drafts`)
      .send({ ...createBody, language: 'en-US' })
      .expect(201);
    expect(drafts.create.mock.calls[0][2].language).toBe('en_US');

    const res = await request(app.getHttpServer())
      .post(`${BASE}/drafts`)
      .send({
        ...createBody,
        origin: { kind: 'other', threadKey: 't', contactName: 'Amy' },
      })
      .expect(422);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(drafts.create).toHaveBeenCalledTimes(1);
  });

  it('a GUEST cannot create or save a draft', async () => {
    await request(app.getHttpServer())
      .post(`${BASE}/drafts`)
      .send(createBody)
      .expect(403);
    await request(app.getHttpServer())
      .patch(`${BASE}/drafts/${ID}`)
      .send({ draftVersion: 0 })
      .expect(403);
    expect(drafts.create).not.toHaveBeenCalled();
    expect(drafts.update).not.toHaveBeenCalled();
  });

  it('PATCH drafts/:id is 200 with the small body', async () => {
    roles.getRole.mockResolvedValue('MEMBER');
    await request(app.getHttpServer())
      .patch(`${BASE}/drafts/${ID}`)
      .send({ draftVersion: 3, title: 'Box' })
      .expect(200, {
        draftVersion: 4,
        lastEditedAt: '2026-12-15T10:00:00.000Z',
      });
    expect(drafts.update).toHaveBeenCalledWith(WS, 'user-1', ID, {
      draftVersion: 3,
      title: 'Box',
    });
  });

  it('PATCH with draftVersion "x" is 422 VALIDATION_FAILED', async () => {
    roles.getRole.mockResolvedValue('MEMBER');
    const res = await request(app.getHttpServer())
      .patch(`${BASE}/drafts/${ID}`)
      .send({ draftVersion: 'x' })
      .expect(422);
    expect(res.body).toMatchObject({
      statusCode: 422,
      code: 'VALIDATION_FAILED',
    });
    expect(drafts.update).not.toHaveBeenCalled();
  });

  it('PATCH drafts/:id with a non-uuid id is 404 TEMPLATE_NOT_FOUND', async () => {
    roles.getRole.mockResolvedValue('MEMBER');
    const res = await request(app.getHttpServer())
      .patch(`${BASE}/drafts/abc`)
      .send({ draftVersion: 0 })
      .expect(404);
    expect(res.body.code).toBe('TEMPLATE_NOT_FOUND');
  });

  it('a DRAFT_CHANGED from the service keeps its envelope', async () => {
    roles.getRole.mockResolvedValue('MEMBER');
    drafts.update.mockRejectedValue(
      templateError('DRAFT_CHANGED', {
        details: { current: { draftVersion: 4 } },
      }),
    );
    const res = await request(app.getHttpServer())
      .patch(`${BASE}/drafts/${ID}`)
      .send({ draftVersion: 3 })
      .expect(409);
    expect(res.body).toEqual({
      statusCode: 409,
      code: 'DRAFT_CHANGED',
      message: 'Someone else changed this draft. Reload to see their version.',
      details: { current: { draftVersion: 4 } },
    });
  });

  // --------------------------------------------------------------- delete

  it('DELETE :id is 204 and deletes one language', async () => {
    roles.getRole.mockResolvedValue('MEMBER');
    await request(app.getHttpServer()).delete(`${BASE}/${ID}`).expect(204);
    await request(app.getHttpServer())
      .delete(`${BASE}/${ID}?scope=language`)
      .expect(204);
    expect(service.deleteTemplate.mock.calls).toEqual([
      [WS, ID, 'language'],
      [WS, ID, 'language'],
    ]);
  });

  it('DELETE ?scope=all is 422 until BE-2', async () => {
    roles.getRole.mockResolvedValue('MEMBER');
    const res = await request(app.getHttpServer())
      .delete(`${BASE}/${ID}?scope=all`)
      .expect(422);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(service.deleteTemplate).not.toHaveBeenCalled();
  });

  it('never reaches the network', () => {
    expect(mockFetchCalls.n).toBe(0);
    expect(mockUndiciCalls.n).toBe(0);
  });
  // ------------------------------------------------------------- :id/test

  describe('POST :id/test', () => {
    const TEST_BODY = {
      channelId: 41,
      to: '+12133734253',
      values: {
        variables: [{ component: 'BODY', key: '1', value: 'Amy' }],
      },
    };

    it('a GUEST cannot send a test (inbox:reply)', async () => {
      await request(app.getHttpServer())
        .post(`${BASE}/${ID}/test`)
        .send(TEST_BODY)
        .expect(403);
      expect(testSend.send).not.toHaveBeenCalled();
    });

    it('a non-tester MEMBER is 403 WHATSAPP_COMING_SOON, before anything runs', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      launch.open = false;
      const res = await request(app.getHttpServer())
        .post(`${BASE}/${ID}/test`)
        .send(TEST_BODY)
        .expect(403);
      expect(res.body).toMatchObject({
        statusCode: 403,
        code: 'WHATSAPP_COMING_SOON',
      });
      expect(testSend.send).not.toHaveBeenCalled();
    });

    it('a tester MEMBER gets 200 with the message id', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      const res = await request(app.getHttpServer())
        .post(`${BASE}/${ID}/test`)
        .send(TEST_BODY)
        .expect(200);
      expect(res.body).toEqual({ messageId: 'wamid.1' });
      expect(testSend.send).toHaveBeenCalledWith(
        WS,
        'user-1',
        ID,
        expect.objectContaining({ channelId: 41, to: '+12133734253' }),
      );
    });

    it('a non-uuid :id is 404 TEMPLATE_NOT_FOUND', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      const res = await request(app.getHttpServer())
        .post(`${BASE}/abc/test`)
        .send(TEST_BODY)
        .expect(404);
      expect(res.body.code).toBe('TEMPLATE_NOT_FOUND');
      expect(testSend.send).not.toHaveBeenCalled();
    });

    it.each([
      ['channelId is not a number', { ...TEST_BODY, channelId: 'x' }],
      ['channelId is below 1', { ...TEST_BODY, channelId: 0 }],
      ['to is over 20 characters', { ...TEST_BODY, to: '+'.padEnd(21, '1') }],
      ['values is missing', { channelId: 41, to: '+12133734253' }],
    ])('a body where %s is 422 VALIDATION_FAILED, not 400', async (_n, body) => {
      roles.getRole.mockResolvedValue('MEMBER');
      const res = await request(app.getHttpServer())
        .post(`${BASE}/${ID}/test`)
        .send(body)
        .expect(422);
      expect(res.body).toMatchObject({
        statusCode: 422,
        code: 'VALIDATION_FAILED',
      });
      expect(testSend.send).not.toHaveBeenCalled();
    });

    it('a 429 from the service reaches the client in the template envelope', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      testSend.send.mockRejectedValue(templateError('RATE_LIMITED'));
      const res = await request(app.getHttpServer())
        .post(`${BASE}/${ID}/test`)
        .send(TEST_BODY)
        .expect(429);
      expect(res.body).toEqual({
        statusCode: 429,
        code: 'RATE_LIMITED',
        message: 'You can send 10 tests an hour. Try again later.',
      });
    });
  });
});
