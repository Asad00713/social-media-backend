import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';

import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { REQUIRE_CAPABILITY } from '../workspace-members/require-capability.decorator';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { WorkspaceRoleService } from '../workspace-members/workspace-role.service';
import { WhatsAppTemplatesController } from './whatsapp-templates.controller';
import { WhatsAppTemplatesService } from './whatsapp-templates.service';
import { TemplateMediaService } from './services/template-media.service';
import { TemplateReadinessService } from './services/template-readiness.service';
import type { Readiness } from './types/readiness';

const WS = '11111111-1111-4111-8111-111111111111';

describe('WhatsAppTemplatesController', () => {
  let app: INestApplication<App>;
  const roles = { getRole: jest.fn(), isPlatformSuperAdmin: jest.fn() };
  const service = {
    listForWorkspace: jest.fn(),
    syncWorkspace: jest.fn(),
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

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [WhatsAppTemplatesController],
      providers: [
        WorkspaceRoleGuard,
        { provide: WorkspaceRoleService, useValue: roles },
        { provide: WhatsAppTemplatesService, useValue: service },
        // The real checks over a stubbed R2: the route's 422s are the service's.
        {
          provide: TemplateMediaService,
          useFactory: () =>
            new TemplateMediaService({} as never, r2 as never, {} as never),
        },
        { provide: TemplateReadinessService, useValue: readiness },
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
    await app.init();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    jest.clearAllMocks();
    roles.getRole.mockResolvedValue('GUEST');
    roles.isPlatformSuperAdmin.mockResolvedValue(false);
    service.listForWorkspace.mockResolvedValue([]);
    service.syncWorkspace.mockResolvedValue({ synced: 1 });
    r2.createPresignedUpload.mockResolvedValue(PRESIGNED);
    readiness.get.mockResolvedValue(READY);
  });

  const capabilityOf = (
    name: 'list' | 'sync' | 'remove' | 'presignUpload' | 'readiness',
  ) =>
    Reflect.getMetadata(
      REQUIRE_CAPABILITY,
      WhatsAppTemplatesController.prototype[name],
    ) as string | undefined;

  it('keeps the list readable at inbox:view and the delete at channels:manage', () => {
    expect(capabilityOf('list')).toBe('inbox:view');
    expect(capabilityOf('remove')).toBe('channels:manage');
  });

  it('syncing from Meta needs inbox:reply', () => {
    expect(capabilityOf('sync')).toBe('inbox:reply');
  });

  const sync = () =>
    request(app.getHttpServer()).post(
      `/workspaces/${WS}/whatsapp-templates/sync`,
    );

  it('refuses a GUEST a forced sync and never calls Meta', async () => {
    await sync().expect(403);
    expect(service.syncWorkspace).not.toHaveBeenCalled();
  });

  it('lets a MEMBER force a sync', async () => {
    roles.getRole.mockResolvedValue('MEMBER');
    await sync().expect(200, { synced: 1 });
    expect(service.syncWorkspace).toHaveBeenCalledWith(WS, { force: true });
  });

  it('still lets a GUEST read the template list', async () => {
    await request(app.getHttpServer())
      .get(`/workspaces/${WS}/whatsapp-templates`)
      .expect(200, []);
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
});
