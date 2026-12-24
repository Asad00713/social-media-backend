import { Test } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { createHmac } from 'node:crypto';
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

// Every collaborator is a mock; both fetches are stubbed so a stray call fails
// loudly, and the last case proves neither was called.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));
const originalFetch = global.fetch;
beforeAll(() => {
  global.fetch = jest
    .fn()
    .mockRejectedValue(new Error('fetch is stubbed in this spec')) as never;
});
afterAll(() => {
  global.fetch = originalFetch;
});

const SECRET = 'app-secret';
const ENV_KEYS = [
  'META_APP_SECRET',
  'MAESTRO_WHATSAPP_PHONE_NUMBER_ID',
] as const;

const sign = (body: string) =>
  'sha256=' + createHmac('sha256', SECRET).update(body).digest('hex');

const KEYS = {
  message_template_id: 9,
  message_template_name: 'weekend_box',
  message_template_language: 'en_US',
};

const STATUS_CHANGE = {
  field: 'message_template_status_update',
  value: { ...KEYS, event: 'APPROVED' },
};
const QUALITY_CHANGE = {
  field: 'message_template_quality_update',
  value: { ...KEYS, previous_quality_score: 'GREEN', new_quality_score: 'RED' },
};
const CATEGORY_CHANGE = {
  field: 'template_category_update',
  value: { ...KEYS, previous_category: 'UTILITY', new_category: 'MARKETING' },
};
const MESSAGE_CHANGE = {
  field: 'messages',
  value: {
    metadata: { phone_number_id: '1010' },
    messages: [
      {
        from: '15551234567',
        id: 'wamid.HBgL',
        timestamp: '1719400000',
        type: 'text',
        text: { body: 'Hi' },
      },
    ],
  },
};

const STATUSES_CHANGE = {
  field: 'messages',
  value: {
    metadata: { phone_number_id: '1010' },
    statuses: [
      {
        id: 'wamid.OUT',
        status: 'read',
        timestamp: '1719400060',
        recipient_id: '15551234567',
      },
    ],
  },
};

const payload = (...changes: object[]) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'waba-1', changes }],
});

describe('WebhooksController — WhatsApp template fields', () => {
  let saved: Record<string, string | undefined>;
  let controller: WebhooksController;
  let ingestQueue: { add: jest.Mock };
  let signalsQueue: { add: jest.Mock };
  let maestroQueue: { add: jest.Mock };
  let templates: Record<
    'applyStatus' | 'applyQuality' | 'applyCategory' | 'applyComponents',
    jest.Mock
  >;
  let deliveries: { apply: jest.Mock };
  let order: string[];

  beforeEach(async () => {
    saved = {};
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.META_APP_SECRET = SECRET;
    order = [];
    const handler = (kind: string) =>
      jest.fn(() => {
        order.push(kind);
        return Promise.resolve();
      });
    templates = {
      applyStatus: handler('status'),
      applyQuality: handler('quality'),
      applyCategory: handler('category'),
      applyComponents: handler('components'),
    };
    deliveries = {
      apply: jest.fn(() => {
        order.push('deliveries');
        return Promise.resolve();
      }),
    };
    ingestQueue = {
      add: jest.fn(() => {
        order.push('ingest');
        return Promise.resolve();
      }),
    };
    maestroQueue = { add: jest.fn().mockResolvedValue(undefined) };
    signalsQueue = { add: jest.fn().mockResolvedValue(undefined) };
    const queues: Record<string, unknown> = {
      [QUEUES.LEAD_INTAKE]: { add: jest.fn() },
      [QUEUES.SLACK_INGEST]: { add: jest.fn() },
      [QUEUES.TELEGRAM_INGEST]: { add: jest.fn() },
      [QUEUES.WHATSAPP_INGEST]: ingestQueue,
      [QUEUES.WHATSAPP_HISTORY]: { add: jest.fn() },
      [QUEUES.WHATSAPP_CAMPAIGN_SIGNALS]: signalsQueue,
      [QUEUES.MAESTRO_BRIDGE]: maestroQueue,
    };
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
        { provide: WhatsAppDeliveryStatusService, useValue: deliveries },
        ...Object.entries(queues).map(([name, useValue]) => ({
          provide: getQueueToken(name),
          useValue,
        })),
      ],
    }).compile();
    controller = moduleRef.get(WebhooksController);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  /** Runs the handler to completion with a correctly signed delivery. */
  async function deliver(body: object, signature?: string) {
    const raw = JSON.stringify(body);
    const res = {
      status: jest.fn(() => {
        order.push('ack');
        return res;
      }),
      send: jest.fn(() => res),
    };
    const req = {
      headers: { 'x-hub-signature-256': signature ?? sign(raw) },
      rawBody: Buffer.from(raw),
      body,
    };
    await controller.handleWhatsAppWebhook(req as never, res as never);
    return res;
  }

  it('a template-only payload runs the handlers and enqueues no ingest job', async () => {
    const res = await deliver(payload(STATUS_CHANGE));
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.send).toHaveBeenCalledWith('EVENT_RECEIVED');
    expect(templates.applyStatus).toHaveBeenCalledWith([
      expect.objectContaining({ metaTemplateId: '9', status: 'APPROVED' }),
    ]);
    expect(templates.applyQuality).not.toHaveBeenCalled();
    expect(ingestQueue.add).not.toHaveBeenCalled();
    expect(maestroQueue.add).not.toHaveBeenCalled();
  });

  it('a payload with messages AND a template field does both', async () => {
    await deliver(payload(STATUS_CHANGE, MESSAGE_CHANGE));
    expect(templates.applyStatus).toHaveBeenCalledTimes(1);
    expect(ingestQueue.add).toHaveBeenCalledTimes(1);
    expect(ingestQueue.add).toHaveBeenCalledWith(
      'whatsapp-ingest',
      // One job per change: it carries its own change, not the template one.
      { payload: payload(MESSAGE_CHANGE) },
      expect.objectContaining({ attempts: 3 }),
    );
    // ACK first, then the messages enqueue, then the template work: a
    // stalled template write can never hold a message back after the ACK.
    expect(order).toEqual(['ack', 'ingest', 'status']);
  });

  it('campaigns hear about messages, not about templates, and never break the rest', async () => {
    await deliver(payload(STATUS_CHANGE));
    expect(signalsQueue.add).not.toHaveBeenCalled();
    signalsQueue.add.mockRejectedValueOnce(new Error('redis down'));
    const both = payload(STATUS_CHANGE, MESSAGE_CHANGE);
    await deliver(both);
    await deliver(both);
    expect(signalsQueue.add).toHaveBeenLastCalledWith(
      'webhook',
      { payload: both },
      expect.objectContaining({ attempts: 8 }),
    );
    expect(ingestQueue.add).toHaveBeenCalledTimes(2);
  });

  it('enqueues the ingest before calling the template service', async () => {
    await deliver(payload(STATUS_CHANGE, QUALITY_CHANGE, MESSAGE_CHANGE));
    const ingestAt = ingestQueue.add.mock.invocationCallOrder[0];
    expect(ingestAt).toBeLessThan(
      templates.applyStatus.mock.invocationCallOrder[0],
    );
    expect(ingestAt).toBeLessThan(
      templates.applyQuality.mock.invocationCallOrder[0],
    );
  });

  it('a message is enqueued even while the template service never answers', async () => {
    templates.applyStatus.mockReturnValueOnce(new Promise<void>(() => {}));
    void deliver(payload(STATUS_CHANGE, MESSAGE_CHANGE));
    // Let the handler run up to the stalled template call.
    await new Promise((r) => setImmediate(r));
    expect(ingestQueue.add).toHaveBeenCalledTimes(1);
    expect(templates.applyStatus).toHaveBeenCalledTimes(1);
  });

  it('a statuses-only messages change (no messages array) is still enqueued', async () => {
    const statusesOnly = payload({
      field: 'messages',
      value: {
        metadata: { phone_number_id: '1010' },
        statuses: [
          {
            id: 'wamid.OUT',
            status: 'delivered',
            timestamp: '1719400001',
            recipient_id: '15551234567',
          },
        ],
      },
    });
    await deliver(statusesOnly);
    expect(ingestQueue.add).toHaveBeenCalledTimes(1);
    expect(ingestQueue.add).toHaveBeenCalledWith(
      'whatsapp-ingest',
      { payload: statusesOnly },
      expect.objectContaining({ attempts: 3 }),
    );
    for (const fn of Object.values(templates)) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it('a statuses-only change reaches the delivery ingest, after the ACK and the enqueue', async () => {
    await deliver(payload(STATUSES_CHANGE));
    expect(deliveries.apply).toHaveBeenCalledTimes(1);
    expect(deliveries.apply).toHaveBeenCalledWith([
      expect.objectContaining({
        phoneNumberId: '1010',
        messageId: 'wamid.OUT',
        status: 'read',
      }),
    ]);
    expect(order).toEqual(['ack', 'ingest', 'deliveries']);
  });

  it('runs after BE-1’s template blocks when one payload carries both', async () => {
    await deliver(payload(STATUS_CHANGE, QUALITY_CHANGE, STATUSES_CHANGE));
    expect(order).toEqual(['ack', 'ingest', 'status', 'quality', 'deliveries']);
  });

  it('a payload with messages and no statuses never calls the delivery ingest', async () => {
    await deliver(payload(MESSAGE_CHANGE));
    await deliver(payload(STATUS_CHANGE));
    expect(deliveries.apply).not.toHaveBeenCalled();
  });

  it('a delivery ingest that throws is logged and the webhook still resolves', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    deliveries.apply.mockRejectedValueOnce(new Error('db down'));
    await expect(deliver(payload(STATUSES_CHANGE))).resolves.toBeDefined();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('WhatsApp delivery status update failed'),
    );
  });

  it('a throwing template block does not stop the delivery ingest', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    templates.applyStatus.mockRejectedValueOnce(new Error('boom'));
    await deliver(payload(STATUS_CHANGE, STATUSES_CHANGE));
    expect(deliveries.apply).toHaveBeenCalledTimes(1);
  });

  it('a bad signature never reaches the delivery ingest', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    await deliver(payload(STATUSES_CHANGE), 'sha256=00');
    expect(deliveries.apply).not.toHaveBeenCalled();
  });

  it('one failing handler does not stop the others', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    templates.applyQuality.mockRejectedValueOnce(new Error('db down'));
    await deliver(payload(STATUS_CHANGE, QUALITY_CHANGE, CATEGORY_CHANGE));
    expect(templates.applyStatus).toHaveBeenCalledTimes(1);
    expect(templates.applyQuality).toHaveBeenCalledTimes(1);
    expect(templates.applyCategory).toHaveBeenCalledTimes(1);
  });

  it('a message payload still reaches the ingest when a template block throws', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    templates.applyStatus.mockRejectedValueOnce(new Error('boom'));
    await expect(
      deliver(payload(STATUS_CHANGE, MESSAGE_CHANGE)),
    ).resolves.toBeDefined();
    expect(ingestQueue.add).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('WhatsApp template status update failed'),
    );
  });

  it('a message-only payload is unchanged: no template handler, one ingest job', async () => {
    await deliver(payload(MESSAGE_CHANGE));
    for (const fn of Object.values(templates)) {
      expect(fn).not.toHaveBeenCalled();
    }
    expect(ingestQueue.add).toHaveBeenCalledTimes(1);
  });

  it('the Maestro number still goes to the bridge, and the template handlers still run after it', async () => {
    process.env.MAESTRO_WHATSAPP_PHONE_NUMBER_ID = '1010';
    await deliver(payload(STATUS_CHANGE, MESSAGE_CHANGE));
    expect(maestroQueue.add).toHaveBeenCalledTimes(1);
    expect(ingestQueue.add).not.toHaveBeenCalled();
    expect(templates.applyStatus).toHaveBeenCalledTimes(1);
    expect(maestroQueue.add.mock.invocationCallOrder[0]).toBeLessThan(
      templates.applyStatus.mock.invocationCallOrder[0],
    );
  });

  it('a bad signature gets 401 and runs nothing', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const res = await deliver(
      payload(STATUS_CHANGE, MESSAGE_CHANGE),
      'sha256=00',
    );
    expect(res.status).toHaveBeenCalledWith(401);
    expect(templates.applyStatus).not.toHaveBeenCalled();
    expect(ingestQueue.add).not.toHaveBeenCalled();
  });

  it('never reaches the network', async () => {
    await deliver(payload(STATUS_CHANGE, MESSAGE_CHANGE));
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockUndiciCalls.n).toBe(0);
  });
});
