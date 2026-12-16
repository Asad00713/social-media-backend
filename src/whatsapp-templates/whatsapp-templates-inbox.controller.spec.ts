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
import { TemplatePickerService } from './services/template-picker.service';
import { templateError } from './whatsapp-template-errors';
import { WhatsAppTemplatesInboxController } from './whatsapp-templates-inbox.controller';

// Nothing here reaches the network (the picker is a mock). Both fetches are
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
afterAll(() => {
  global.fetch = originalFetch;
});

const WS = '11111111-1111-4111-8111-111111111111';
const URL = `/inbox/workspaces/${WS}/dms/41:1010:15550188/whatsapp-templates`;

describe('WhatsAppTemplatesInboxController', () => {
  let app: INestApplication<App>;
  const roles = { getRole: jest.fn(), isPlatformSuperAdmin: jest.fn() };
  const picker = { forThread: jest.fn() };
  // The launch guard is overridden; this flag closes it for one case.
  const launch = { open: true };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [WhatsAppTemplatesInboxController],
      providers: [
        WorkspaceRoleGuard,
        { provide: WorkspaceRoleService, useValue: roles },
        { provide: TemplatePickerService, useValue: picker },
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
    launch.open = true;
    roles.getRole.mockResolvedValue('GUEST');
    roles.isPlatformSuperAdmin.mockResolvedValue(false);
    picker.forThread.mockResolvedValue({
      contact: {
        firstName: 'Amy',
        phone: '+15550188',
        lastTemplateLanguage: null,
      },
      groups: { usedWithContact: [], ready: [], waiting: [], cantSend: [] },
      libraryCounts: { drafts: 0, rejected: 0 },
    });
  });

  it('requires inbox:view and sits behind the plan gate and the launch guard, in order', () => {
    expect(
      Reflect.getMetadata(
        REQUIRE_CAPABILITY,
        // eslint-disable-next-line @typescript-eslint/unbound-method
        WhatsAppTemplatesInboxController.prototype.pickerData,
      ),
    ).toBe('inbox:view');
    expect(
      Reflect.getMetadata(REQUIRES_FEATURE, WhatsAppTemplatesInboxController),
    ).toBe('inbox:use');
    expect(
      Reflect.getMetadata('__guards__', WhatsAppTemplatesInboxController),
    ).toEqual([
      JwtAuthGuard,
      WhatsAppLaunchGuard,
      WorkspaceRoleGuard,
      PlanFeatureGuard,
    ]);
  });

  it('a GUEST (inbox:view) gets 200 and the picker', async () => {
    const res = await request(app.getHttpServer()).get(URL).expect(200);
    expect(res.body.contact.firstName).toBe('Amy');
    expect(picker.forThread).toHaveBeenCalledWith(
      WS,
      '41:1010:15550188',
      'GUEST',
    );
  });

  it('a non-tester is 403 WHATSAPP_COMING_SOON and nothing is read', async () => {
    launch.open = false;
    const res = await request(app.getHttpServer()).get(URL).expect(403);
    expect(res.body).toMatchObject({
      statusCode: 403,
      code: 'WHATSAPP_COMING_SOON',
      message: 'WhatsApp is coming soon.',
    });
    expect(picker.forThread).not.toHaveBeenCalled();
  });

  it('a thread that is not WhatsApp is 404 in the template envelope', async () => {
    picker.forThread.mockRejectedValue(templateError('WABA_NOT_FOUND'));
    const res = await request(app.getHttpServer()).get(URL).expect(404);
    expect(res.body).toMatchObject({ statusCode: 404, code: 'WABA_NOT_FOUND' });
  });

  it('a workspace id that is not a uuid never reaches the picker', async () => {
    await request(app.getHttpServer())
      .get('/inbox/workspaces/nope/dms/41:1010:15550188/whatsapp-templates')
      .expect(400);
    expect(picker.forThread).not.toHaveBeenCalled();
  });
});
