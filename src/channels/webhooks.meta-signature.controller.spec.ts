import { Test } from '@nestjs/testing';
import { INestApplication, Logger } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { WebhooksController } from './webhooks.controller';
import { InboxService } from '../inbox/inbox.service';
import { FacebookService } from './services/facebook.service';
import { InstagramService } from './services/instagram.service';
import { ChannelService } from './services/channel.service';
import { TemplateWebhooksService } from '../whatsapp-templates/template-webhooks.service';
import { WhatsAppDeliveryStatusService } from '../inbox/services/whatsapp-delivery-status.service';
import { QUEUES } from '../queue/queue.module';
import { MetaDmMediaService } from '../inbox/services/meta-dm-media.service';
import { InboxReactionsService } from '../inbox/services/inbox-reactions.service';
import { AvatarRehostService } from '../inbox/services/avatar-rehost.service';

// No real request may leave this spec: the global fetch and undici's are both
// stubbed (the WhatsApp delivery cases below run the real controller code).
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: jest.fn(() =>
    Promise.reject(new Error('undici fetch is stubbed in this spec')),
  ),
}));

const ENV_KEYS = [
  'META_APP_SECRET',
  'INSTAGRAM_CLIENT_SECRET',
  'THREADS_CLIENT_SECRET',
  'META_WEBHOOK_VERIFY_TOKEN',
] as const;

const sign = (secret: string, body: string) =>
  'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

describe('WebhooksController — Meta signature + verify token', () => {
  let app: INestApplication;
  let saved: Record<string, string | undefined>;
  let processMeta: jest.SpyInstance;
  let processThreads: jest.SpyInstance;
  let deliveryStatuses: { apply: jest.Mock };
  let templates: Record<
    'applyStatus' | 'applyQuality' | 'applyCategory' | 'applyComponents',
    jest.Mock
  >;
  let whatsappQueue: { add: jest.Mock };

  const server = () => app.getHttpServer() as Parameters<typeof request>[0];

  async function build() {
    const queueNames = [
      QUEUES.LEAD_INTAKE,
      QUEUES.SLACK_INGEST,
      QUEUES.TELEGRAM_INGEST,
      QUEUES.WHATSAPP_INGEST,
      QUEUES.WHATSAPP_HISTORY,
      QUEUES.WHATSAPP_CAMPAIGN_SIGNALS,
      QUEUES.MAESTRO_BRIDGE,
    ];
    whatsappQueue = { add: jest.fn() };
    const moduleRef = await Test.createTestingModule({
      controllers: [WebhooksController],
      providers: [
        { provide: InboxService, useValue: {} },
        { provide: FacebookService, useValue: {} },
        { provide: InstagramService, useValue: {} },
        { provide: ChannelService, useValue: {} },
        { provide: TemplateWebhooksService, useValue: templates },
        // The Meta DM path is not under test here.
        { provide: MetaDmMediaService, useValue: {} },
        { provide: InboxReactionsService, useValue: {} },
        { provide: AvatarRehostService, useValue: { rehost: jest.fn() } },
        { provide: WhatsAppDeliveryStatusService, useValue: deliveryStatuses },
        ...queueNames.map((q) => ({
          provide: getQueueToken(q),
          useValue:
            q === QUEUES.WHATSAPP_INGEST ? whatsappQueue : { add: jest.fn() },
        })),
      ],
    }).compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    await app.init();
  }

  beforeEach(() => {
    saved = {};
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.META_APP_SECRET = 'app-secret';
    process.env.INSTAGRAM_CLIENT_SECRET = 'ig-secret';
    process.env.THREADS_CLIENT_SECRET = 'th-secret';
    deliveryStatuses = { apply: jest.fn().mockResolvedValue(undefined) };
    templates = {
      applyStatus: jest.fn().mockResolvedValue(undefined),
      applyQuality: jest.fn().mockResolvedValue(undefined),
      applyCategory: jest.fn().mockResolvedValue(undefined),
      applyComponents: jest.fn().mockResolvedValue(undefined),
    };
    jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('global fetch is stubbed in this spec'));
    processMeta = jest
      .spyOn(WebhooksController.prototype as any, 'processMetaWebhook')
      .mockResolvedValue(undefined);
    processThreads = jest
      .spyOn(WebhooksController.prototype as any, 'processThreadsWebhook')
      .mockResolvedValue(undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await app?.close();
  });

  const cases = [
    { source: 'instagram', secret: 'ig-secret', spy: () => processMeta },
    { source: 'facebook', secret: 'app-secret', spy: () => processMeta },
    { source: 'threads', secret: 'th-secret', spy: () => processThreads },
  ] as const;

  describe.each(cases)('POST /webhooks/$source', ({ source, secret, spy }) => {
    const payload = { object: source, entry: [] };
    const raw = JSON.stringify(payload);

    it('accepts a correctly signed delivery and processes it', async () => {
      await build();
      const res = await request(server())
        .post(`/webhooks/${source}`)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', sign(secret, raw))
        .send(raw);
      expect(res.status).toBe(200);
      expect(res.text).toBe('EVENT_RECEIVED');
      expect(spy()).toHaveBeenCalledTimes(1);
      const [firstArg] = spy().mock.calls[0] as unknown[];
      expect(firstArg).toEqual(payload);
    });

    it('rejects an unsigned delivery', async () => {
      await build();
      const res = await request(server())
        .post(`/webhooks/${source}`)
        .set('Content-Type', 'application/json')
        .send(raw);
      expect(res.status).toBe(401);
      expect(spy()).not.toHaveBeenCalled();
    });

    it('rejects a delivery signed with the wrong secret', async () => {
      await build();
      const res = await request(server())
        .post(`/webhooks/${source}`)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', sign('wrong', raw))
        .send(raw);
      expect(res.status).toBe(401);
      expect(spy()).not.toHaveBeenCalled();
    });
  });

  it('rejects unsigned deliveries on every endpoint when no secret is configured', async () => {
    delete process.env.META_APP_SECRET;
    delete process.env.INSTAGRAM_CLIENT_SECRET;
    delete process.env.THREADS_CLIENT_SECRET;
    await build();
    for (const source of ['instagram', 'facebook', 'threads']) {
      const res = await request(server())
        .post(`/webhooks/${source}`)
        .set('Content-Type', 'application/json')
        .send('{}');
      expect(res.status).toBe(401);
    }
    expect(processMeta).not.toHaveBeenCalled();
    expect(processThreads).not.toHaveBeenCalled();
  });

  it('refuses verification when no verify token is configured', async () => {
    await build();
    const res = await request(server()).get(
      '/webhooks/facebook?hub.mode=subscribe&hub.verify_token=webondev_verify_123&hub.challenge=x',
    );
    expect(res.status).toBe(403);
  });

  it('answers the challenge when the configured token matches', async () => {
    process.env.META_WEBHOOK_VERIFY_TOKEN = 't';
    await build();
    const res = await request(server()).get(
      '/webhooks/facebook?hub.mode=subscribe&hub.verify_token=t&hub.challenge=x',
    );
    expect(res.status).toBe(200);
    expect(res.text).toBe('x');
  });

  describe('POST /webhooks/whatsapp: delivery statuses', () => {
    const statusPayload = (statuses: object[]) => ({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-1',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: '1010' },
                statuses,
              },
            },
          ],
        },
      ],
    });
    const READ = {
      id: 'wamid.A',
      status: 'read',
      timestamp: '1719400060',
      recipient_id: '15551234567',
    };
    const post = (body: object) => {
      const raw = JSON.stringify(body);
      return request(server())
        .post('/webhooks/whatsapp')
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', sign('app-secret', raw))
        .send(raw);
    };
    /** The handler keeps working after the ACK: wait for the call. */
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 100 && !done(); i++) {
        await new Promise((r) => setImmediate(r));
      }
    };

    it('a signed statuses-only payload (no messages) reaches the delivery ingest, and no template handler', async () => {
      await build();
      const res = await post(statusPayload([READ]));
      expect(res.status).toBe(200);
      expect(res.text).toBe('EVENT_RECEIVED');
      await until(() => deliveryStatuses.apply.mock.calls.length > 0);
      expect(deliveryStatuses.apply).toHaveBeenCalledTimes(1);
      const [statuses] = deliveryStatuses.apply.mock.calls[0] as [unknown[]];
      expect(statuses).toHaveLength(1);
      expect(statuses[0]).toMatchObject({
        phoneNumberId: '1010',
        messageId: 'wamid.A',
        status: 'read',
        recipientId: '15551234567',
      });
      for (const apply of Object.values(templates)) {
        expect(apply).not.toHaveBeenCalled();
      }
    });

    it('an unsigned statuses payload is rejected and never reaches the ingest', async () => {
      await build();
      const res = await request(server())
        .post('/webhooks/whatsapp')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify(statusPayload([READ])));
      expect(res.status).toBe(401);
      expect(deliveryStatuses.apply).not.toHaveBeenCalled();
    });

    it('a payload with no statuses never calls the delivery ingest', async () => {
      await build();
      await post({ object: 'whatsapp_business_account', entry: [] });
      await until(() => false);
      expect(deliveryStatuses.apply).not.toHaveBeenCalled();
    });

    it('a delivery ingest that throws is logged, never an error out of the webhook', async () => {
      deliveryStatuses.apply.mockRejectedValue(new Error('db down'));
      await build();
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      const res = await post(statusPayload([READ]));
      expect(res.status).toBe(200);
      await until(() => error.mock.calls.length > 0);
      expect(
        error.mock.calls.some((c) =>
          String(c[0]).includes('delivery status update failed'),
        ),
      ).toBe(true);
    });

    it('the statuses payload is still handed to the message ingest queue as before', async () => {
      await build();
      await post(statusPayload([READ]));
      await until(() => whatsappQueue.add.mock.calls.length > 0);
      expect(whatsappQueue.add).toHaveBeenCalledTimes(1);
    });
  });

  describe('rejected-delivery warning throttle', () => {
    afterEach(() => jest.useRealTimers());

    it('logs at most once per source per minute and still returns 401', async () => {
      await build();
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      const hit = (source: string) =>
        request(server())
          .post(`/webhooks/${source}`)
          .set('Content-Type', 'application/json')
          .send('{}');
      const rejects = () =>
        warn.mock.calls.filter((c) =>
          String(c[0]).includes('signature verification failed'),
        ).length;

      expect((await hit('instagram')).status).toBe(401);
      expect((await hit('instagram')).status).toBe(401);
      expect(rejects()).toBe(1);

      await hit('facebook');
      expect(rejects()).toBe(2);

      jest.advanceTimersByTime(59_000);
      await hit('instagram');
      expect(rejects()).toBe(2);

      jest.advanceTimersByTime(2_000);
      expect((await hit('instagram')).status).toBe(401);
      expect(rejects()).toBe(3);
    });
  });
});
