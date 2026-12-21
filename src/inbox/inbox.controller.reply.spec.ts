import {
  ConflictException,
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
const base = `/inbox/workspaces/${WS}`;

const roles = { getRole: jest.fn(), isPlatformSuperAdmin: jest.fn() };
const inbox = {
  reply: jest.fn(),
  commentOnPost: jest.fn(),
  sendDm: jest.fn(),
  sendDmTemplate: jest.fn(),
};
const launch = { isEnabledFor: jest.fn() };
const built = {
  forComment: jest.fn(),
  forDm: jest.fn(),
};

const LEGACY_COMMENT = { id: ITEM, platformItemId: 'p-1', text: 'hi' };
const LEGACY_DM = { id: ITEM, platformItemId: 'm-1', text: 'hi' };
const NODE = { id: ITEM, replies: [] };
const ENTRY = { kind: 'message', id: ITEM };
const ROW = { id: 'conv-1' };

/** Nth argument of a mock's first call. */
const arg = (fn: jest.Mock, n: number): unknown =>
  (fn.mock.calls[0] as unknown[])[n];

const SENT_AT = '2026-10-26T10:00:00.000Z';

jest.setTimeout(30000);

describe('InboxController reply routes', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [InboxController],
      providers: [
        // The controller carries @RequiresFeature, so its guard is a real
        // dependency now. A stub plan that passes keeps these tests about
        // what they were written for (roles, validation) rather than
        // plans; plan-feature.guard.spec.ts covers the gate itself.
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
        { provide: WhatsAppLaunch, useValue: launch },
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
    inbox.reply.mockResolvedValue(LEGACY_COMMENT);
    inbox.commentOnPost.mockResolvedValue(LEGACY_COMMENT);
    inbox.sendDm.mockResolvedValue(LEGACY_DM);
    inbox.sendDmTemplate.mockResolvedValue(LEGACY_DM);
    // A non-tester unless a test says otherwise.
    launch.isEnabledFor.mockReturnValue(false);
    built.forComment.mockResolvedValue({ node: NODE, row: ROW });
    built.forDm.mockResolvedValue({ entry: ENTRY, row: ROW });
  });

  const http = () => request(app.getHttpServer());

  it('comment reply returns the legacy fields AND node AND row', async () => {
    const res = await http()
      .post(`${base}/comments/${ITEM}/reply`)
      .send({ text: 'hi' })
      .expect(201);
    expect(res.body).toEqual({ ...LEGACY_COMMENT, node: NODE, row: ROW });
    expect(built.forComment).toHaveBeenCalledWith(WS, 'user-1', LEGACY_COMMENT);
  });

  it('comment on a post returns legacy + node + row, and never applies markDone', async () => {
    const res = await http()
      .post(`${base}/threads/7:p1/comments`)
      .send({ text: 'hi' })
      .expect(201);
    expect(res.body).toEqual({ ...LEGACY_COMMENT, node: NODE, row: ROW });
    expect(inbox.commentOnPost).toHaveBeenCalledWith(
      WS,
      'user-1',
      '7:p1',
      'hi',
    );
  });

  it('sending a DM returns legacy + entry + row', async () => {
    const res = await http()
      .post(`${base}/dms/7:conv/messages`)
      .send({ text: 'hi' })
      .expect(201);
    expect(res.body).toEqual({ ...LEGACY_DM, entry: ENTRY, row: ROW });
    expect(built.forDm).toHaveBeenCalledWith(WS, 'user-1', LEGACY_DM);
  });

  it('a template send returns legacy + entry + row, accepting and ignoring a deprecated markDone', async () => {
    const res = await http()
      .post(`${base}/dms/7:conv/template`)
      .send({ name: 'tpl', language: 'en', markDone: true })
      .expect(201);
    expect(res.body).toEqual({ ...LEGACY_DM, entry: ENTRY, row: ROW });
    expect(inbox.sendDmTemplate).toHaveBeenCalledWith(WS, 'user-1', '7:conv', {
      name: 'tpl',
      language: 'en',
    });
    // A send changes no status (0111): no options travel, markDone included.
    expect(inbox.sendDmTemplate.mock.calls[0]).toHaveLength(4);
  });

  describe('template send and the WhatsApp tester gate (R1)', () => {
    const TEMPLATE_ID = '33333333-3333-4333-8333-333333333333';
    const VALUES = { variables: [] };

    it('a non-tester posting templateId + values is 403 WHATSAPP_COMING_SOON, service not called', async () => {
      const res = await http()
        .post(`${base}/dms/7:conv/template`)
        .send({ templateId: TEMPLATE_ID, values: VALUES })
        .expect(403);
      expect(res.body).toMatchObject({ code: 'WHATSAPP_COMING_SOON' });
      expect(inbox.sendDmTemplate).not.toHaveBeenCalled();
    });

    it('a non-tester posting only values is gated too', async () => {
      await http()
        .post(`${base}/dms/7:conv/template`)
        .send({ name: 'a', language: 'en', values: VALUES })
        .expect(403);
      expect(inbox.sendDmTemplate).not.toHaveBeenCalled();
    });

    it('a non-tester posting the legacy { name, language } still gets 201', async () => {
      await http()
        .post(`${base}/dms/7:conv/template`)
        .send({ name: 'a', language: 'en' })
        .expect(201);
      expect(inbox.sendDmTemplate).toHaveBeenCalledTimes(1);
      expect(launch.isEnabledFor).not.toHaveBeenCalled();
    });

    it('a null templateId and null values are absent: the legacy body is not gated', async () => {
      await http()
        .post(`${base}/dms/7:conv/template`)
        .send({ templateId: null, values: null, name: 'a', language: 'en' })
        .expect(201);
      expect(launch.isEnabledFor).not.toHaveBeenCalled();
      expect(inbox.sendDmTemplate).toHaveBeenCalledTimes(1);
    });

    it('a null templateId alone is a 400, never a 500 from the database', async () => {
      launch.isEnabledFor.mockReturnValue(true);
      await http()
        .post(`${base}/dms/7:conv/template`)
        .send({ templateId: null })
        .expect(400);
      expect(inbox.sendDmTemplate).not.toHaveBeenCalled();
    });

    it('a tester posting templateId + values is 201 and the service gets them', async () => {
      launch.isEnabledFor.mockReturnValue(true);
      await http()
        .post(`${base}/dms/7:conv/template`)
        .send({ templateId: TEMPLATE_ID, values: VALUES })
        .expect(201);
      expect(arg(inbox.sendDmTemplate, 3)).toMatchObject({
        templateId: TEMPLATE_ID,
        values: VALUES,
      });
    });

    it.each([
      ['neither templateId nor name', {}],
      ['a name without a language', { name: 'a' }],
      ['a templateId that is not a UUID', { templateId: 'nope' }],
      [
        'values with a bad component',
        {
          templateId: TEMPLATE_ID,
          values: {
            variables: [{ component: 'FOOTER', key: '1', value: 'x' }],
          },
        },
      ],
    ])('%s is a 400', async (_n, body) => {
      launch.isEnabledFor.mockReturnValue(true);
      await http().post(`${base}/dms/7:conv/template`).send(body).expect(400);
      expect(inbox.sendDmTemplate).not.toHaveBeenCalled();
    });
  });

  it('forwards { typingStartedAt: Date, force } to the service and drops a deprecated markDone', async () => {
    await http()
      .post(`${base}/comments/${ITEM}/reply`)
      .send({
        text: 'hi',
        markDone: false,
        typingStartedAt: SENT_AT,
        force: true,
      })
      .expect(201);
    const opts = arg(inbox.reply, 4) as {
      typingStartedAt: Date;
      force: boolean;
    };
    expect(opts).toEqual({
      typingStartedAt: new Date(SENT_AT),
      force: true,
    });
    expect(opts).not.toHaveProperty('markDone');
    expect(opts.typingStartedAt).toBeInstanceOf(Date);

    await http()
      .post(`${base}/dms/7:conv/messages`)
      .send({
        text: 'hi',
        markDone: false,
        typingStartedAt: SENT_AT,
        force: true,
      })
      .expect(201);
    expect(arg(inbox.sendDm, 5)).toEqual({
      typingStartedAt: new Date(SENT_AT),
      force: true,
    });
    expect(arg(inbox.sendDm, 5)).not.toHaveProperty('markDone');
  });

  it('passes a voice note on as a voice note, so WhatsApp and Telegram send it as one', async () => {
    await http()
      .post(`${base}/dms/7:conv/messages`)
      .send({
        text: '',
        attachments: [
          {
            kind: 'voice',
            url: 'https://pub.r2.dev/inbox/voice/a.wav',
            contentType: 'audio/wav',
          },
        ],
      })
      .expect(201);
    expect(arg(inbox.sendDm, 4)).toEqual([
      {
        kind: 'voice',
        url: 'https://pub.r2.dev/inbox/voice/a.wav',
        contentType: 'audio/wav',
      },
    ]);
  });

  it('passes a file on with its original name and byte size', async () => {
    await http()
      .post(`${base}/dms/7:conv/messages`)
      .send({
        text: '',
        attachments: [
          {
            kind: 'file',
            url: 'https://pub.r2.dev/inbox/file/3f9a.pdf',
            contentType: 'application/pdf',
            thumbnailUrl: null,
            name: 'Q3 report.pdf',
            size: 48213,
          },
        ],
      })
      .expect(201);
    expect(arg(inbox.sendDm, 4)).toEqual([
      {
        kind: 'file',
        url: 'https://pub.r2.dev/inbox/file/3f9a.pdf',
        contentType: 'application/pdf',
        name: 'Q3 report.pdf',
        size: 48213,
      },
    ]);
  });

  it.each([
    [{ size: -1 }],
    [{ size: 1.5 }],
    [{ size: '12' }],
    [{ name: 'a'.repeat(256) }],
    [{ name: 7 }],
  ])('an attachment with %j is a 400, nothing sent', async (bad) => {
    await http()
      .post(`${base}/dms/7:conv/messages`)
      .send({
        text: '',
        attachments: [
          {
            kind: 'file',
            url: 'https://pub.r2.dev/inbox/file/3f9a.pdf',
            contentType: 'application/pdf',
            ...bad,
          },
        ],
      })
      .expect(400);
    expect(inbox.sendDm).not.toHaveBeenCalled();
  });

  it('sends no opts keys the client did not send', async () => {
    await http()
      .post(`${base}/comments/${ITEM}/reply`)
      .send({ text: 'hi' })
      .expect(201);
    expect(arg(inbox.reply, 4)).toStrictEqual({});
  });

  it.each([
    [`comments/${ITEM}/reply`, { text: 'hi', markDone: 'yes' }],
    [`comments/${ITEM}/reply`, { text: 'hi', typingStartedAt: 'soon' }],
    [`comments/${ITEM}/reply`, { text: 'hi', force: 'yes' }],
    ['dms/7:conv/messages', { text: 'hi', markDone: 'yes' }],
    ['dms/7:conv/messages', { text: 'hi', typingStartedAt: 'soon' }],
    ['dms/7:conv/template', { name: 'a', language: 'en', markDone: 'yes' }],
  ])('POST %s %j is a 400', async (path, body) => {
    await http().post(`${base}/${path}`).send(body).expect(400);
    expect(inbox.reply).not.toHaveBeenCalled();
    expect(inbox.sendDm).not.toHaveBeenCalled();
    expect(inbox.sendDmTemplate).not.toHaveBeenCalled();
  });

  it('rejects a GUEST on all four routes before the service', async () => {
    roles.getRole.mockResolvedValue('GUEST');
    await http()
      .post(`${base}/comments/${ITEM}/reply`)
      .send({ text: 'hi' })
      .expect(403);
    await http()
      .post(`${base}/threads/7:p1/comments`)
      .send({ text: 'hi' })
      .expect(403);
    await http()
      .post(`${base}/dms/7:conv/messages`)
      .send({ text: 'hi' })
      .expect(403);
    await http()
      .post(`${base}/dms/7:conv/template`)
      .send({ name: 'a', language: 'en' })
      .expect(403);
    expect(inbox.reply).not.toHaveBeenCalled();
    expect(inbox.commentOnPost).not.toHaveBeenCalled();
    expect(inbox.sendDm).not.toHaveBeenCalled();
    expect(inbox.sendDmTemplate).not.toHaveBeenCalled();
  });

  it('a REPLIED_FIRST ConflictException arrives as 409 with that body', async () => {
    const body = {
      code: 'REPLIED_FIRST',
      reply: { by: null, text: 'on it', at: SENT_AT },
    };
    inbox.sendDm.mockRejectedValue(new ConflictException(body));
    const res = await http()
      .post(`${base}/dms/7:conv/messages`)
      .send({ text: 'hi', typingStartedAt: SENT_AT })
      .expect(409);
    expect(res.body).toMatchObject(body);
    expect(built.forDm).not.toHaveBeenCalled();
  });

  it.each(['reply', 'commentOnPost', 'sendDm', 'sendDmTemplate'] as const)(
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

  it('POST threads/:threadKey/comments is { text } only: markDone is a 400', async () => {
    await http()
      .post(`${base}/threads/7:p1/comments`)
      .send({ text: 'hi', markDone: true })
      .expect(400);
    expect(inbox.commentOnPost).not.toHaveBeenCalled();
  });

  it('an explicit null typingStartedAt / markDone / force means "not sent", not 1970', async () => {
    await http()
      .post(`${base}/comments/${ITEM}/reply`)
      .send({ text: 'hi', typingStartedAt: null, markDone: null, force: null })
      .expect(201);
    expect(arg(inbox.reply, 4)).toStrictEqual({});
  });

  it.each([
    ['comments/' + ITEM + '/reply', 'forComment', LEGACY_COMMENT],
    ['threads/7:p1/comments', 'forComment', LEGACY_COMMENT],
    ['dms/7:conv/messages', 'forDm', LEGACY_DM],
    ['dms/7:conv/template', 'forDm', LEGACY_DM],
  ] as const)(
    'POST %s: a builder failure after the send still answers 201 with the legacy body and row null',
    async (path, builderFn, legacy) => {
      built[builderFn].mockRejectedValue(new Error('pool timeout'));
      const body = path.endsWith('template')
        ? { name: 'a', language: 'en' }
        : { text: 'hi' };
      const res = await http().post(`${base}/${path}`).send(body).expect(201);
      expect(res.body).toEqual({ ...legacy, row: null });
    },
  );
});
