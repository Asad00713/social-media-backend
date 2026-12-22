// PUT …/dms/:threadKey/messages/:itemId/reaction and PATCH …/messages/:itemId:
// validation, the inbox:reply gate, and the `{ entry }` / `{ entry, row }`
// bodies built from the row the service returns.
import {
  BadRequestException,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';

jest.mock('../drizzle/db', () => ({ db: {} }));

import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CloudflareR2Service } from '../media/cloudflare-r2.service';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { WorkspaceRoleService } from '../workspace-members/workspace-role.service';
import { CommentActionsService } from './conversations/services/comment-actions.service';
import { ReplyResponseBuilder } from './conversations/services/reply-response.builder';
import { REQUIRE_CAPABILITY } from '../workspace-members/require-capability.decorator';
import { WhatsAppLaunch } from '../channels/whatsapp-launch';
import { InboxController } from './inbox.controller';
import { InboxService } from './inbox.service';
import { ScheduledMessagesService } from './services/scheduled-messages.service';
import { PlanFeatureGuard } from '../billing/plan/plan-feature.guard';
import { SubscriptionLookupService } from '../billing/services/subscription-lookup.service';

const WS = '11111111-1111-4111-8111-111111111111';
const ITEM = '22222222-2222-4222-8222-222222222222';
const base = `/inbox/workspaces/${WS}/dms/7:conv/messages/${ITEM}`;

const roles = { getRole: jest.fn(), isPlatformSuperAdmin: jest.fn() };
const inbox = { reactToDm: jest.fn(), editDm: jest.fn() };
const built = { entryOfDm: jest.fn(), forUpdatedDm: jest.fn() };

const ITEM_ROW = { id: ITEM, text: 'hi' };
const ENTRY = { kind: 'message', id: ITEM };
const ROW = { id: 'conv-1' };

jest.setTimeout(30000);

describe('InboxController message actions', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [InboxController],
      providers: [
        PlanFeatureGuard,
        {
          provide: SubscriptionLookupService,
          useValue: {
            findByWorkspaceId: () => Promise.resolve({ planCode: 'MAX' }),
          },
        },
        WorkspaceRoleGuard,
        { provide: WorkspaceRoleService, useValue: roles },
        { provide: InboxService, useValue: inbox },
        { provide: ReplyResponseBuilder, useValue: built },
        { provide: WhatsAppLaunch, useValue: { isEnabledFor: jest.fn() } },
        { provide: CommentActionsService, useValue: {} },
        { provide: ScheduledMessagesService, useValue: {} },
        { provide: CloudflareR2Service, useValue: {} },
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
    app = moduleRef.createNestApplication<INestApplication<App>>();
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
    jest.resetAllMocks();
    roles.getRole.mockResolvedValue('MEMBER');
    roles.isPlatformSuperAdmin.mockResolvedValue(false);
    inbox.reactToDm.mockResolvedValue(ITEM_ROW);
    inbox.editDm.mockResolvedValue(ITEM_ROW);
    built.entryOfDm.mockResolvedValue(ENTRY);
    built.forUpdatedDm.mockResolvedValue({ entry: ENTRY, row: ROW });
  });

  const http = () => request(app.getHttpServer());

  it('PUT reaction sets ours and answers { entry }', async () => {
    const res = await http()
      .put(`${base}/reaction`)
      .send({ emoji: '👍' })
      .expect(200);
    expect(res.body).toEqual({ entry: ENTRY });
    expect(inbox.reactToDm).toHaveBeenCalledWith(
      WS,
      'user-1',
      '7:conv',
      ITEM,
      '👍',
    );
    expect(built.entryOfDm).toHaveBeenCalledWith(WS, ITEM_ROW);
  });

  it('PUT reaction with null removes ours', async () => {
    await http().put(`${base}/reaction`).send({ emoji: null }).expect(200);
    expect(inbox.reactToDm).toHaveBeenCalledWith(
      WS,
      'user-1',
      '7:conv',
      ITEM,
      null,
    );
  });

  it.each([
    ['no emoji', {}],
    ['two emoji', { emoji: '👍👍' }],
    ['text', { emoji: 'ok' }],
  ])('PUT reaction with %s is a 400', async (_name, body) => {
    await http().put(`${base}/reaction`).send(body).expect(400);
    expect(inbox.reactToDm).not.toHaveBeenCalled();
  });

  it('PATCH edits and answers { entry, row }', async () => {
    const res = await http().patch(base).send({ text: 'fixed' }).expect(200);
    expect(res.body).toEqual({ entry: ENTRY, row: ROW });
    expect(inbox.editDm).toHaveBeenCalledWith(
      WS,
      'user-1',
      '7:conv',
      ITEM,
      'fixed',
    );
    expect(built.forUpdatedDm).toHaveBeenCalledWith(WS, ITEM_ROW);
  });

  it.each([
    ['no text', {}],
    ['blank text', { text: '   ' }],
    ['attachments', { text: 'x', attachments: [] }],
  ])('PATCH with %s is a 400', async (_name, body) => {
    await http().patch(base).send(body).expect(400);
    expect(inbox.editDm).not.toHaveBeenCalled();
  });

  it('a non-UUID item id is a 400 on both', async () => {
    const bad = `/inbox/workspaces/${WS}/dms/7:conv/messages/nope`;
    await http().put(`${bad}/reaction`).send({ emoji: '👍' }).expect(400);
    await http().patch(bad).send({ text: 'x' }).expect(400);
    expect(inbox.reactToDm).not.toHaveBeenCalled();
    expect(inbox.editDm).not.toHaveBeenCalled();
  });

  it('a service refusal arrives as is', async () => {
    inbox.editDm.mockRejectedValue(
      new BadRequestException("WhatsApp doesn't let you edit a sent message."),
    );
    const res = await http().patch(base).send({ text: 'x' }).expect(400);
    expect((res.body as { message: string }).message).toBe(
      "WhatsApp doesn't let you edit a sent message.",
    );
    expect(built.forUpdatedDm).not.toHaveBeenCalled();
  });

  it('rejects a GUEST on both before the service', async () => {
    roles.getRole.mockResolvedValue('GUEST');
    await http().put(`${base}/reaction`).send({ emoji: '👍' }).expect(403);
    await http().patch(base).send({ text: 'x' }).expect(403);
    expect(inbox.reactToDm).not.toHaveBeenCalled();
    expect(inbox.editDm).not.toHaveBeenCalled();
  });

  it.each(['reactToDm', 'editDm'] as const)(
    '%s requires inbox:reply',
    (name) => {
      expect(
        Reflect.getMetadata(
          REQUIRE_CAPABILITY,
          InboxController.prototype[name],
        ),
      ).toBe('inbox:reply');
    },
  );
});
