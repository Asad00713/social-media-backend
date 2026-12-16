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
import { TemplateMediaService } from './services/template-media.service';
import { TemplateReadinessService } from './services/template-readiness.service';
import { TemplateWritesService } from './services/template-writes.service';
import { TemplateGroupOpsService } from './services/template-group-ops.service';
import { TemplateLibraryService } from './services/template-library.service';
import { SavedPlacesService } from './services/saved-places.service';
import type { Readiness } from './types/readiness';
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
  | 'sendTest'
  | 'presignUpload'
  | 'readiness'
  | 'submitDraft'
  | 'edit'
  | 'addLanguage'
  | 'duplicate'
  | 'libraryPage'
  | 'useLibraryTemplate'
  | 'savedPlaces'
  | 'createSavedPlace';

describe('WhatsAppTemplatesController', () => {
  let app: INestApplication<App>;
  const roles = { getRole: jest.fn(), isPlatformSuperAdmin: jest.fn() };
  const groupOps = {
    delete: jest.fn(),
    addLanguage: jest.fn(),
    duplicate: jest.fn(),
  };
  const templateSync = { syncWorkspace: jest.fn() };
  const reads = {
    listAccounts: jest.fn(),
    listGroups: jest.fn(),
    getGroup: jest.fn(),
  };
  const PRESIGNED = {
    key: `whatsapp/template-media/${WS}/user-1/1700000000000-${'a'.repeat(24)}.jpg`,
    uploadUrl:
      'https://acct.r2.cloudflarestorage.com/bucket/x?X-Amz-Signature=s',
    publicUrl: `https://pub.r2.dev/whatsapp/template-media/${WS}/user-1/1700000000000-${'a'.repeat(24)}.jpg`,
    requiredHeaders: {},
    expiresIn: 300,
  };
  const r2 = { createPresignedUpload: jest.fn() };
  const READY: Readiness = {
    catalog: { state: 'connected', catalogId: 'c1', name: 'Daybreak beans' },
    flows: { state: 'none', published: [] },
    calling: [
      { channelId: 41, displayPhoneNumber: '+1 555 0134', state: 'enabled' },
    ],
  };
  const readiness = { get: jest.fn() };
  const names = { check: jest.fn() };
  const drafts = { create: jest.fn(), update: jest.fn() };
  const testSend = { send: jest.fn() };
  const writes = { submit: jest.fn(), edit: jest.fn() };
  const library = { browse: jest.fn(), use: jest.fn() };
  const places = { list: jest.fn(), create: jest.fn() };
  // The launch guard is overridden; this flag closes it for one case.
  const launch = { open: true };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [WhatsAppTemplatesController],
      providers: [
        WorkspaceRoleGuard,
        { provide: WorkspaceRoleService, useValue: roles },
        { provide: TemplateGroupOpsService, useValue: groupOps },
        // The real checks over a stubbed R2: the route's 422s are the service's.
        {
          provide: TemplateMediaService,
          useFactory: () =>
            new TemplateMediaService({} as never, r2 as never, {} as never),
        },
        { provide: TemplateReadinessService, useValue: readiness },
        { provide: TemplateSyncService, useValue: templateSync },
        { provide: TemplateReadService, useValue: reads },
        { provide: TemplateNamesService, useValue: names },
        { provide: TemplateDraftsService, useValue: drafts },
        { provide: TemplateTestSendService, useValue: testSend },
        { provide: TemplateWritesService, useValue: writes },
        { provide: TemplateLibraryService, useValue: library },
        { provide: SavedPlacesService, useValue: places },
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
    groupOps.delete.mockResolvedValue(undefined);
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
    r2.createPresignedUpload.mockResolvedValue(PRESIGNED);
    readiness.get.mockResolvedValue(READY);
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
    ['submitDraft', 'channels:manage'],
    ['edit', 'channels:manage'],
    ['addLanguage', 'channels:manage'],
    ['duplicate', 'channels:manage'],
    ['libraryPage', 'channels:manage'],
    ['useLibraryTemplate', 'channels:manage'],
    ['savedPlaces', 'inbox:reply'],
    ['createSavedPlace', 'channels:manage'],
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
    expect(groupOps.delete).not.toHaveBeenCalled();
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
    expect(groupOps.delete.mock.calls).toEqual([
      [WS, ID, 'language'],
      [WS, ID, 'language'],
    ]);
  });

  it('DELETE ?scope=all reaches the service with all', async () => {
    roles.getRole.mockResolvedValue('MEMBER');
    await request(app.getHttpServer())
      .delete(`${BASE}/${ID}?scope=all`)
      .expect(204);
    expect(groupOps.delete).toHaveBeenCalledWith(WS, ID, 'all');
  });

  it('DELETE ?scope=group (unknown) is 422 VALIDATION_FAILED and deletes nothing', async () => {
    roles.getRole.mockResolvedValue('MEMBER');
    const res = await request(app.getHttpServer())
      .delete(`${BASE}/${ID}?scope=group`)
      .expect(422);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(groupOps.delete).not.toHaveBeenCalled();
  });

  it('a GUEST cannot delete', async () => {
    await request(app.getHttpServer())
      .delete(`${BASE}/${ID}?scope=all`)
      .expect(403);
    expect(groupOps.delete).not.toHaveBeenCalled();
  });

  it('a Meta refusal on delete keeps its envelope', async () => {
    roles.getRole.mockResolvedValue('MEMBER');
    groupOps.delete.mockRejectedValue(
      templateError('DISABLED_UNDELETABLE', {
        details: { languages: ['en_US'] },
      }),
    );
    const res = await request(app.getHttpServer())
      .delete(`${BASE}/${ID}?scope=all`)
      .expect(409);
    expect(res.body).toEqual({
      statusCode: 409,
      code: 'DISABLED_UNDELETABLE',
      message: 'Meta doesn’t allow deleting a disabled template.',
      details: { languages: ['en_US'] },
    });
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

  describe('POST drafts/:id/submit', () => {
    const submit = (id: string, body: Record<string, unknown>) =>
      request(app.getHttpServer())
        .post(`${BASE}/drafts/${id}/submit`)
        .send(body);

    it('is 200 with the row when Meta answered', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      writes.submit.mockResolvedValue({
        httpStatus: 200,
        body: { id: ID, status: 'PENDING' },
      });
      await submit(ID, { draftVersion: 7 }).expect(200, {
        id: ID,
        status: 'PENDING',
      });
      expect(writes.submit).toHaveBeenCalledWith(WS, 'user-1', ID, 7);
    });

    it('is 202 { status: SUBMITTING } when Meta did not answer', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      writes.submit.mockResolvedValue({
        httpStatus: 202,
        body: { status: 'SUBMITTING' },
      });
      await submit(ID, { draftVersion: 7 }).expect(202, {
        status: 'SUBMITTING',
      });
    });

    it('draftVersion "x" or -1 is 422 VALIDATION_FAILED and submits nothing', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      for (const draftVersion of ['x', -1]) {
        const res = await submit(ID, { draftVersion }).expect(422);
        expect(res.body.code).toBe('VALIDATION_FAILED');
      }
      expect(writes.submit).not.toHaveBeenCalled();
    });

    it('a non-uuid id is 404 TEMPLATE_NOT_FOUND', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      const res = await submit('abc', { draftVersion: 1 }).expect(404);
      expect(res.body.code).toBe('TEMPLATE_NOT_FOUND');
      expect(writes.submit).not.toHaveBeenCalled();
    });

    it('a GUEST cannot submit', async () => {
      await submit(ID, { draftVersion: 1 }).expect(403);
      expect(writes.submit).not.toHaveBeenCalled();
    });

    it('a service error keeps its envelope', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      writes.submit.mockRejectedValue(
        templateError('NAME_TAKEN', {
          params: { name: 'weekend_box' },
          details: { groupKey: '1234:weekend_box' },
        }),
      );
      const res = await submit(ID, { draftVersion: 1 }).expect(409);
      expect(res.body).toEqual({
        statusCode: 409,
        code: 'NAME_TAKEN',
        message: 'weekend_box already exists. Add a language to it instead.',
        details: { groupKey: '1234:weekend_box' },
      });
    });
  });

  describe('POST :id/edit', () => {
    const SPEC = { version: 1, category: 'MARKETING' };
    const edit = (id: string, body: Record<string, unknown>) =>
      request(app.getHttpServer()).post(`${BASE}/${id}/edit`).send(body);

    it('is 200 with the row once Meta accepted the edit, as the caller', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      writes.edit.mockResolvedValue({
        httpStatus: 200,
        body: { id: ID, status: 'PENDING' },
      });
      await edit(ID, { spec: SPEC, ttlSeconds: null }).expect(200, {
        id: ID,
        status: 'PENDING',
      });
      expect(writes.edit).toHaveBeenCalledWith(WS, 'user-1', ID, {
        spec: SPEC,
        ttlSeconds: null,
      });
      expect(reads.getGroup).not.toHaveBeenCalled();
    });

    it('is 202 with the row as it stands when Meta did not answer', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      writes.edit.mockResolvedValue({
        httpStatus: 202,
        body: { id: ID, status: 'APPROVED' },
      });
      await edit(ID, { spec: SPEC, ttlSeconds: 3600 }).expect(202, {
        id: ID,
        status: 'APPROVED',
      });
      expect(writes.edit.mock.calls[0][3].ttlSeconds).toBe(3600);
    });

    it('a missing or non-integer ttlSeconds, or a spec that is not an object, is 422 VALIDATION_FAILED', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      for (const body of [
        { spec: SPEC },
        { spec: SPEC, ttlSeconds: 'x' },
        { spec: SPEC, ttlSeconds: 1.5 },
        { spec: 'x', ttlSeconds: null },
      ]) {
        const res = await edit(ID, body).expect(422);
        expect(res.body.code).toBe('VALIDATION_FAILED');
      }
      expect(writes.edit).not.toHaveBeenCalled();
    });

    it('a non-uuid id is 404 TEMPLATE_NOT_FOUND', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      const res = await edit('abc', { spec: SPEC, ttlSeconds: null }).expect(
        404,
      );
      expect(res.body.code).toBe('TEMPLATE_NOT_FOUND');
      expect(writes.edit).not.toHaveBeenCalled();
    });

    it('a GUEST cannot edit', async () => {
      await edit(ID, { spec: SPEC, ttlSeconds: null }).expect(403);
      expect(writes.edit).not.toHaveBeenCalled();
    });

    it('a quota refusal keeps its envelope', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      writes.edit.mockRejectedValue(
        templateError('EDIT_QUOTA_DAY', {
          params: { time: 'Dec 16, 7:00 AM' },
          details: { nextEditAt: '2026-12-16T07:00:00.000Z' },
        }),
      );
      const res = await edit(ID, { spec: SPEC, ttlSeconds: null }).expect(429);
      expect(res.body).toEqual({
        statusCode: 429,
        code: 'EDIT_QUOTA_DAY',
        message:
          'Approved templates can be edited once a day. Try again after Dec 16, 7:00 AM.',
        details: { nextEditAt: '2026-12-16T07:00:00.000Z' },
      });
    });
  });

  describe('POST :id/languages', () => {
    const add = (id: string, body: Record<string, unknown>) =>
      request(app.getHttpServer()).post(`${BASE}/${id}/languages`).send(body);

    it('is 201 with the new draft, as the caller; en-US arrives as en_US', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      groupOps.addLanguage.mockResolvedValue({ id: 'new', status: 'DRAFT' });
      await add(ID, { language: 'en-US', startFrom: 'empty' }).expect(201, {
        id: 'new',
        status: 'DRAFT',
      });
      expect(groupOps.addLanguage).toHaveBeenCalledWith(WS, 'user-1', ID, {
        language: 'en_US',
        startFrom: 'empty',
      });
    });

    it('a language that is not a Meta code, or a startFrom other than copy/empty, is 422 VALIDATION_FAILED', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      for (const body of [
        { language: 'English', startFrom: 'copy' },
        { language: 'ar', startFrom: 'blank' },
        { startFrom: 'copy' },
        { language: 'ar' },
      ]) {
        const res = await add(ID, body).expect(422);
        expect(res.body.code).toBe('VALIDATION_FAILED');
      }
      expect(groupOps.addLanguage).not.toHaveBeenCalled();
    });

    it('a non-uuid id is 404 TEMPLATE_NOT_FOUND', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      const res = await add('abc', {
        language: 'ar',
        startFrom: 'copy',
      }).expect(404);
      expect(res.body.code).toBe('TEMPLATE_NOT_FOUND');
      expect(groupOps.addLanguage).not.toHaveBeenCalled();
    });

    it('a GUEST cannot add a language', async () => {
      await add(ID, { language: 'ar', startFrom: 'copy' }).expect(403);
      expect(groupOps.addLanguage).not.toHaveBeenCalled();
    });

    it('NAME_TAKEN from the service keeps its envelope', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      groupOps.addLanguage.mockRejectedValue(
        templateError('NAME_TAKEN', {
          params: { name: 'weekend_box' },
          details: { groupKey: '1234:weekend_box' },
        }),
      );
      const res = await add(ID, {
        language: 'en_US',
        startFrom: 'copy',
      }).expect(409);
      expect(res.body).toEqual({
        statusCode: 409,
        code: 'NAME_TAKEN',
        message: 'weekend_box already exists. Add a language to it instead.',
        details: { groupKey: '1234:weekend_box' },
      });
    });
  });

  describe('POST :id/duplicate', () => {
    const dup = (id: string) =>
      request(app.getHttpServer()).post(`${BASE}/${id}/duplicate`);

    it('is 201 with the new draft, as the caller', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      groupOps.duplicate.mockResolvedValue({ id: 'copy', status: 'DRAFT' });
      await dup(ID).expect(201, { id: 'copy', status: 'DRAFT' });
      expect(groupOps.duplicate).toHaveBeenCalledWith(WS, 'user-1', ID);
    });

    it('a non-uuid id is 404 TEMPLATE_NOT_FOUND', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      const res = await dup('abc').expect(404);
      expect(res.body.code).toBe('TEMPLATE_NOT_FOUND');
      expect(groupOps.duplicate).not.toHaveBeenCalled();
    });

    it('a GUEST cannot duplicate', async () => {
      await dup(ID).expect(403);
      expect(groupOps.duplicate).not.toHaveBeenCalled();
    });
  });

  describe('GET readiness', () => {
    const get = (query: string) =>
      request(app.getHttpServer()).get(
        `/workspaces/${WS}/whatsapp-templates/readiness${query}`,
      );

    it('needs channels:manage', () => {
      expect(capabilityOf('readiness')).toBe('channels:manage');
    });

    it('a MEMBER reaches the readiness service, not GET /:id', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      await get('?wabaId=1234').expect(200, READY);
      expect(readiness.get).toHaveBeenCalledWith(WS, '1234', {
        fresh: false,
      });
      expect(reads.getGroup).not.toHaveBeenCalled();
    });

    it('fresh=1 (Check) skips the cache', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      await get('?wabaId=1234&fresh=1').expect(200);
      expect(readiness.get).toHaveBeenCalledWith(WS, '1234', { fresh: true });
    });

    it('refuses a GUEST and asks Meta nothing', async () => {
      await get('?wabaId=1234').expect(403);
      expect(readiness.get).not.toHaveBeenCalled();
    });
  });

  describe('POST uploads/presign', () => {
    const presign = (body: Record<string, unknown>) =>
      request(app.getHttpServer())
        .post(`/workspaces/${WS}/whatsapp-templates/uploads/presign`)
        .send(body);

    it('needs inbox:reply (the builder and the inbox both upload)', () => {
      expect(capabilityOf('presignUpload')).toBe('inbox:reply');
    });

    it('refuses a GUEST and signs nothing', async () => {
      await presign({
        format: 'IMAGE',
        contentType: 'image/jpeg',
        sizeBytes: 412_000,
        filename: 'weekend-box.jpg',
      }).expect(403);
      expect(r2.createPresignedUpload).not.toHaveBeenCalled();
    });

    it('refuses a MEMBER’s 22 MB MOV with 422 MEDIA_TYPE_NOT_ALLOWED, before signing', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      const res = await presign({
        format: 'VIDEO',
        contentType: 'video/quicktime',
        sizeBytes: 22_000_000,
        filename: 'latte-art.mov',
      }).expect(422);
      expect(res.body).toEqual({
        statusCode: 422,
        code: 'MEDIA_TYPE_NOT_ALLOWED',
        message: 'latte-art.mov can’t be used: it’s a MOV file.',
        details: { allowed: ['video/mp4', 'video/3gpp'] },
      });
      expect(r2.createPresignedUpload).not.toHaveBeenCalled();
    });

    it('signs a valid JPG on the template kind and returns R2’s answer unchanged', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      await presign({
        format: 'IMAGE',
        contentType: 'image/jpeg',
        sizeBytes: 412_000,
        filename: 'weekend-box.jpg',
      }).expect(201, PRESIGNED);
      expect(r2.createPresignedUpload).toHaveBeenCalledWith({
        workspaceId: WS,
        userId: 'user-1',
        kind: 'wa-template-media',
        contentType: 'image/jpeg',
        sizeBytes: 412_000,
        filename: 'weekend-box.jpg',
      });
    });

    it('a workspace id that is not a uuid never reaches R2', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      const res = await request(app.getHttpServer())
        .post('/workspaces/not-a-uuid/whatsapp-templates/uploads/presign')
        .send({
          format: 'IMAGE',
          contentType: 'image/jpeg',
          sizeBytes: 1,
          filename: 'a.jpg',
        });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(r2.createPresignedUpload).not.toHaveBeenCalled();
    });
  });

  describe('GET library', () => {
    const PAGE = { items: [], total: null, after: null };
    const get = (query: Record<string, string>) =>
      request(app.getHttpServer()).get(`${BASE}/library`).query(query);

    it('a MEMBER reaches the library service, not GET /:id; en-US arrives as en_US', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      library.browse.mockResolvedValue(PAGE);
      await get({
        wabaId: '1234',
        category: 'UTILITY',
        language: 'en-US',
        search: 'address',
        topic: 'ACCOUNT_UPDATE',
        after: 'c24',
      }).expect(200, PAGE);
      expect(library.browse).toHaveBeenCalledWith(WS, {
        wabaId: '1234',
        category: 'UTILITY',
        language: 'en_US',
        search: 'address',
        topic: 'ACCOUNT_UPDATE',
        after: 'c24',
      });
      expect(reads.getGroup).not.toHaveBeenCalled();
    });

    it('a topic Meta has not documented passes through if it is an enum', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      library.browse.mockResolvedValue(PAGE);
      await get({
        wabaId: '1234',
        category: 'UTILITY',
        topic: 'SOME_NEW_TOPIC',
      }).expect(200);
      expect(library.browse.mock.calls[0][1].topic).toBe('SOME_NEW_TOPIC');
    });

    it.each([
      ['a label topic', { topic: 'Order management' }],
      ['a lower-case topic', { topic: 'order_management' }],
      ['MARKETING', { category: 'MARKETING' }],
      ['no category', { category: undefined }],
    ])(
      '%s is 422 VALIDATION_FAILED and asks Meta nothing',
      async (_, patch) => {
        roles.getRole.mockResolvedValue('MEMBER');
        const query: Record<string, string> = {
          wabaId: '1234',
          category: 'UTILITY',
        };
        for (const [k, v] of Object.entries(patch)) {
          if (v === undefined) delete query[k];
          else query[k] = v;
        }
        const res = await get(query).expect(422);
        expect(res.body.code).toBe('VALIDATION_FAILED');
        expect(library.browse).not.toHaveBeenCalled();
      },
    );

    it('refuses a GUEST and asks Meta nothing', async () => {
      await get({ wabaId: '1234', category: 'UTILITY' }).expect(403);
      expect(library.browse).not.toHaveBeenCalled();
    });
  });

  describe('POST library/use', () => {
    const BODY = {
      wabaId: '1234',
      libraryTemplateName: 'account_creation_confirmation',
      name: 'account_ready',
      language: 'en_US',
      category: 'UTILITY',
      buttonInputs: [
        {
          type: 'URL',
          url: {
            baseUrl: 'https://daybreak.co/verify',
            urlSuffixExample: null,
          },
        },
        { type: 'PHONE_NUMBER', phoneNumber: '+12025550134' },
      ],
    };
    const use = (body: Record<string, unknown>) =>
      request(app.getHttpServer()).post(`${BASE}/library/use`).send(body);

    it('is 201 with the new row, as the caller', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      library.use.mockResolvedValue({
        httpStatus: 201,
        body: { id: ID, status: 'APPROVED' },
      });
      await use(BODY).expect(201, { id: ID, status: 'APPROVED' });
      expect(library.use).toHaveBeenCalledWith(
        WS,
        'user-1',
        expect.objectContaining({
          libraryTemplateName: 'account_creation_confirmation',
          buttonInputs: [
            {
              type: 'URL',
              url: {
                baseUrl: 'https://daybreak.co/verify',
                urlSuffixExample: null,
              },
            },
            { type: 'PHONE_NUMBER', phoneNumber: '+12025550134' },
          ],
        }),
      );
    });

    it('is 202 with the row as it stands when Meta did not answer', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      library.use.mockResolvedValue({
        httpStatus: 202,
        body: { id: ID, status: 'SUBMITTING' },
      });
      await use(BODY).expect(202, { id: ID, status: 'SUBMITTING' });
    });

    it.each([
      [
        'an http base URL',
        {
          url: { baseUrl: 'http://daybreak.co/verify', urlSuffixExample: null },
        },
      ],
      [
        'a base URL already carrying {{1}}',
        {
          url: {
            baseUrl: 'https://daybreak.co/{{1}}',
            urlSuffixExample: '1042',
          },
        },
      ],
      [
        'a suffix example with a space',
        {
          url: { baseUrl: 'https://daybreak.co/o/', urlSuffixExample: '10 42' },
        },
      ],
      ['a URL input with no url', {}],
    ])('%s is 422 VALIDATION_FAILED', async (_, patch) => {
      roles.getRole.mockResolvedValue('MEMBER');
      const res = await use({
        ...BODY,
        buttonInputs: [{ type: 'URL', ...patch }],
      }).expect(422);
      expect(res.body.code).toBe('VALIDATION_FAILED');
      expect(library.use).not.toHaveBeenCalled();
    });

    it.each(['+1 202 555 0134', '2025550134', '+1555', 'call me'])(
      'phone %s (not E.164) is 422 VALIDATION_FAILED',
      async (phoneNumber) => {
        roles.getRole.mockResolvedValue('MEMBER');
        const res = await use({
          ...BODY,
          buttonInputs: [{ type: 'PHONE_NUMBER', phoneNumber }],
        }).expect(422);
        expect(res.body.code).toBe('VALIDATION_FAILED');
        expect(library.use).not.toHaveBeenCalled();
      },
    );

    it('a MARKETING category is 422 VALIDATION_FAILED', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      const res = await use({ ...BODY, category: 'MARKETING' }).expect(422);
      expect(res.body.code).toBe('VALIDATION_FAILED');
    });

    it('a GUEST cannot use a library template', async () => {
      await use(BODY).expect(403);
      expect(library.use).not.toHaveBeenCalled();
    });

    it('a service error keeps its envelope', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      library.use.mockRejectedValue(
        templateError('NAME_TAKEN', {
          params: { name: 'account_ready' },
          details: { groupKey: '1234:account_ready' },
        }),
      );
      const res = await use(BODY).expect(409);
      expect(res.body).toEqual({
        statusCode: 409,
        code: 'NAME_TAKEN',
        message: 'account_ready already exists. Add a language to it instead.',
        details: { groupKey: '1234:account_ready' },
      });
    });
  });

  describe('saved places', () => {
    const PLACE = {
      id: '44444444-4444-4444-8444-444444444444',
      name: 'Daybreak Roasters',
      address: '12 Mott St, New York',
      latitude: 40.7128,
      longitude: -74.006,
    };
    const BODY = {
      name: 'Daybreak Roasters',
      address: '12 Mott St, New York',
      latitude: 40.7128,
      longitude: -74.006,
    };
    const list = () => request(app.getHttpServer()).get(`${BASE}/saved-places`);
    const create = (body: Record<string, unknown>) =>
      request(app.getHttpServer()).post(`${BASE}/saved-places`).send(body);

    it('a MEMBER lists the workspace’s places (never read as a template id)', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      places.list.mockResolvedValue({ places: [PLACE] });
      await list().expect(200, { places: [PLACE] });
      expect(places.list).toHaveBeenCalledWith(WS);
      expect(reads.getGroup).not.toHaveBeenCalled();
    });

    it('a MEMBER saves a place: 201, trimmed, as the caller', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      places.create.mockResolvedValue(PLACE);
      await create({
        ...BODY,
        name: '  Daybreak Roasters ',
        address: ' 12 Mott St, New York  ',
      }).expect(201, PLACE);
      expect(places.create).toHaveBeenCalledWith(WS, 'user-1', BODY);
    });

    it('longitude -180 and latitude 90 are accepted', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      places.create.mockResolvedValue(PLACE);
      await create({ ...BODY, latitude: 90, longitude: -180 }).expect(201);
      expect(places.create.mock.calls[0][2]).toMatchObject({
        latitude: 90,
        longitude: -180,
      });
    });

    it.each([
      ['latitude 91', { latitude: 91 }],
      ['latitude -90.5', { latitude: -90.5 }],
      ['longitude 180.1', { longitude: 180.1 }],
      ['a latitude sent as text', { latitude: '40.7' }],
      ['a blank name', { name: '   ' }],
      ['an address over 1024 characters', { address: 'a'.repeat(1025) }],
      ['no address', { address: undefined }],
    ])('%s is 422 VALIDATION_FAILED and saves nothing', async (_, patch) => {
      roles.getRole.mockResolvedValue('MEMBER');
      const res = await create({ ...BODY, ...patch }).expect(422);
      expect(res.body.code).toBe('VALIDATION_FAILED');
      expect(places.create).not.toHaveBeenCalled();
    });

    it('a GUEST can neither list nor save places', async () => {
      await list().expect(403);
      await create(BODY).expect(403);
      expect(places.list).not.toHaveBeenCalled();
      expect(places.create).not.toHaveBeenCalled();
    });
  });

  it('never reaches the network', () => {
    expect(mockFetchCalls.n).toBe(0);
    expect(mockUndiciCalls.n).toBe(0);
  });
});
