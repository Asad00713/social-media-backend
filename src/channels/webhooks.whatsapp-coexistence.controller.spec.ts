import { Test } from '@nestjs/testing';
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

const meta = (pnid: string) => ({
  display_phone_number: '15550001111',
  phone_number_id: pnid,
});

const messages = (pnid: string, id = 'wamid.LIVE') => ({
  field: 'messages',
  value: {
    messaging_product: 'whatsapp',
    metadata: meta(pnid),
    messages: [
      {
        from: '15551234567',
        id,
        timestamp: '1719400000',
        type: 'text',
        text: { body: 'Hi' },
      },
    ],
  },
});

const echoes = (pnid: string, id = 'wamid.ECHO') => ({
  field: 'smb_message_echoes',
  value: {
    messaging_product: 'whatsapp',
    metadata: meta(pnid),
    message_echoes: [
      {
        from: '15550001111',
        to: '15551234567',
        id,
        timestamp: '1719400001',
        type: 'text',
        text: { body: 'From the app' },
      },
    ],
  },
});

const history = (
  pnid: string,
  id = 'wamid.HIST',
  chunkOrder = 1,
  phase = 0,
) => ({
  field: 'history',
  value: {
    messaging_product: 'whatsapp',
    metadata: meta(pnid),
    history: [
      {
        metadata: { phase, chunk_order: chunkOrder, progress: 10 },
        threads: [
          {
            id: '15551234567',
            messages: [
              {
                from: '15551234567',
                id,
                timestamp: '1719300000',
                type: 'text',
                text: { body: 'old' },
              },
            ],
          },
        ],
      },
    ],
  },
});

const stateSync = (pnid: string) => ({
  field: 'smb_app_state_sync',
  value: {
    messaging_product: 'whatsapp',
    metadata: meta(pnid),
    state_sync: [
      {
        type: 'contact',
        action: 'add',
        contact: {
          full_name: 'Sam',
          first_name: 'Sam',
          phone_number: '15551234567',
        },
        metadata: { timestamp: '1719400002' },
      },
    ],
  },
});

const accountUpdate = {
  field: 'account_update',
  value: {
    event: 'PARTNER_ADDED',
    waba_info: { waba_id: 'waba-1', owner_business_id: 'biz-1' },
  },
};

const STATUS_CHANGE = {
  field: 'message_template_status_update',
  value: {
    message_template_id: 9,
    message_template_name: 'weekend_box',
    message_template_language: 'en_US',
    event: 'APPROVED',
  },
};

const payload = (...changes: object[]) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'waba-1', time: 1719400000, changes }],
});

type AddCall = [
  string,
  { payload: unknown },
  {
    attempts: number;
    removeOnComplete?: boolean;
    removeOnFail?: number;
    deduplication?: { id: string; ttl: number };
  },
];

describe('WebhooksController — WhatsApp coexistence routing', () => {
  let saved: Record<string, string | undefined>;
  let controller: WebhooksController;
  let ingestQueue: { add: jest.Mock };
  let historyQueue: { add: jest.Mock };
  let maestroQueue: { add: jest.Mock };
  const signalsQueue = { add: jest.fn() };
  let templates: Record<string, jest.Mock>;

  beforeEach(async () => {
    saved = {};
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.META_APP_SECRET = SECRET;
    templates = {
      applyStatus: jest.fn().mockResolvedValue(undefined),
      applyQuality: jest.fn().mockResolvedValue(undefined),
      applyCategory: jest.fn().mockResolvedValue(undefined),
      applyComponents: jest.fn().mockResolvedValue(undefined),
    };
    ingestQueue = { add: jest.fn().mockResolvedValue(undefined) };
    historyQueue = { add: jest.fn().mockResolvedValue(undefined) };
    maestroQueue = { add: jest.fn().mockResolvedValue(undefined) };
    const queues: Record<string, unknown> = {
      [QUEUES.LEAD_INTAKE]: { add: jest.fn() },
      [QUEUES.SLACK_INGEST]: { add: jest.fn() },
      [QUEUES.TELEGRAM_INGEST]: { add: jest.fn() },
      [QUEUES.WHATSAPP_INGEST]: ingestQueue,
      [QUEUES.WHATSAPP_HISTORY]: historyQueue,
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
        {
          provide: WhatsAppDeliveryStatusService,
          useValue: { apply: jest.fn().mockResolvedValue(undefined) },
        },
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

  async function deliver(body: object) {
    const raw = JSON.stringify(body);
    const res: { status: jest.Mock; send: jest.Mock } = {
      status: jest.fn(() => res),
      send: jest.fn(() => res),
    };
    const req = {
      headers: { 'x-hub-signature-256': sign(raw) },
      rawBody: Buffer.from(raw),
      body,
    };
    await controller.handleWhatsAppWebhook(req as never, res as never);
    return res;
  }

  const ingestCalls = () => ingestQueue.add.mock.calls as AddCall[];
  const historyCalls = () => historyQueue.add.mock.calls as AddCall[];
  /** Every add on either WhatsApp queue, live first. */
  const allCalls = () => [...ingestCalls(), ...historyCalls()];
  const dedupId = (call: AddCall) => call[2].deduplication?.id;
  const changeOf = (call: AddCall) =>
    (call[1].payload as { entry: { changes: { field: string }[] }[] }).entry[0]
      .changes;

  it('one delivery with a messages and a history change is two jobs, each with only its own change, history on its own queue', async () => {
    await deliver(payload(messages('106'), history('106', 'wamid.LIVE')));
    expect(ingestCalls().map((c) => c[0])).toEqual(['whatsapp-ingest']);
    expect(historyCalls().map((c) => c[0])).toEqual(['whatsapp-history']);
    const calls = allCalls();
    const [a, b] = calls;
    expect(dedupId(a)).toBeDefined();
    expect(dedupId(b)).toBeDefined();
    expect(dedupId(a)).not.toBe(dedupId(b));
    for (const call of calls) {
      const changes = changeOf(call);
      expect(changes).toHaveLength(1);
      expect(changes[0].field).toBe(
        call[0] === 'whatsapp-ingest' ? 'messages' : 'history',
      );
      // Completed jobs are not kept: a history payload is megabytes. The
      // dedup is TTL'd, so dropping the job does not reopen a replay.
      expect(call[2]).toEqual(
        expect.objectContaining({
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: true,
          removeOnFail: 100,
          deduplication: expect.objectContaining({
            ttl: 24 * 60 * 60 * 1000,
          }) as unknown,
        }),
      );
    }
  });

  it('a history-only delivery goes to the history queue, never the live one', async () => {
    await deliver(payload(history('106')));
    expect(historyQueue.add).toHaveBeenCalledTimes(1);
    expect(historyCalls()[0][0]).toBe('whatsapp-history');
    expect(ingestQueue.add).not.toHaveBeenCalled();
  });

  it.each([
    ['smb_message_echoes', echoes('106'), 'whatsapp-echoes'],
    ['smb_app_state_sync', stateSync('106'), 'whatsapp-state-sync'],
    ['account_update', accountUpdate, 'whatsapp-account-update'],
  ])(
    '%s becomes the %s job on the live queue',
    async (_field, change, jobName) => {
      await deliver(payload(change));
      expect(ingestQueue.add).toHaveBeenCalledTimes(1);
      expect(ingestCalls()[0][0]).toBe(jobName);
      expect(ingestCalls()[0][2]).toEqual(
        expect.objectContaining({ removeOnComplete: true, removeOnFail: 100 }),
      );
      expect(historyQueue.add).not.toHaveBeenCalled();
      expect(maestroQueue.add).not.toHaveBeenCalled();
    },
  );

  it('a mixed delivery: live changes on the live queue in order, history on its own', async () => {
    await deliver(
      payload(
        messages('106'),
        history('106'),
        echoes('106'),
        stateSync('106'),
        accountUpdate,
      ),
    );
    expect(ingestCalls().map((c) => c[0])).toEqual([
      'whatsapp-ingest',
      'whatsapp-echoes',
      'whatsapp-state-sync',
      'whatsapp-account-update',
    ]);
    expect(historyCalls().map((c) => c[0])).toEqual(['whatsapp-history']);
    expect(changeOf(historyCalls()[0])[0].field).toBe('history');
  });

  it('the same wamid on a message, an echo and a history follow-up is three jobs', async () => {
    await deliver(
      payload(
        messages('106', 'wamid.B'),
        echoes('106', 'wamid.B'),
        history('106', 'wamid.B'),
      ),
    );
    const ids = allCalls().map(dedupId);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
  });

  it('two history chunks sharing a first message id are not collapsed', async () => {
    await deliver(payload(history('106', 'wamid.A', 1)));
    await deliver(payload(history('106', 'wamid.A', 2)));
    const [one, two] = historyCalls();
    expect(dedupId(one)).not.toBe(dedupId(two));
  });

  it('the same delivery posted twice carries the same dedup id both times', async () => {
    const body = payload(messages('106'), echoes('106'), history('106'));
    await deliver(body);
    await deliver(body);
    const live = ingestCalls();
    const past = historyCalls();
    expect(live).toHaveLength(4);
    expect(past).toHaveLength(2);
    expect(live.slice(0, 2).map(dedupId)).toEqual(live.slice(2).map(dedupId));
    expect(dedupId(past[0])).toBe(dedupId(past[1]));
  });

  it('a template-only delivery enqueues no ingest job and still runs the template handlers', async () => {
    await deliver(payload(STATUS_CHANGE));
    expect(ingestQueue.add).not.toHaveBeenCalled();
    expect(maestroQueue.add).not.toHaveBeenCalled();
    expect(templates.applyStatus).toHaveBeenCalledTimes(1);
  });

  it('a template change next to a coexistence change: both are handled', async () => {
    await deliver(payload(STATUS_CHANGE, echoes('106')));
    expect(ingestQueue.add).toHaveBeenCalledTimes(1);
    expect(templates.applyStatus).toHaveBeenCalledTimes(1);
  });

  describe('with a dedicated Maestro number', () => {
    beforeEach(() => {
      process.env.MAESTRO_WHATSAPP_PHONE_NUMBER_ID = '999';
    });

    it('a messages change for it goes to the bridge, not the inbox', async () => {
      const body = payload(messages('999'));
      await deliver(body);
      expect(maestroQueue.add).toHaveBeenCalledTimes(1);
      expect(maestroQueue.add).toHaveBeenCalledWith(
        'whatsapp-update',
        { channel: 'whatsapp', payload: body },
        expect.objectContaining({
          attempts: 2,
          deduplication: {
            id: expect.stringMatching(/^wa-messages-[0-9a-f]{40}$/) as string,
            ttl: 24 * 60 * 60 * 1000,
          },
        }),
      );
      expect(ingestQueue.add).not.toHaveBeenCalled();
    });

    it('an echo for it reaches neither queue', async () => {
      await deliver(payload(echoes('999')));
      expect(maestroQueue.add).not.toHaveBeenCalled();
      expect(ingestQueue.add).not.toHaveBeenCalled();
    });

    it('history for it reaches neither queue', async () => {
      await deliver(payload(history('999')));
      expect(maestroQueue.add).not.toHaveBeenCalled();
      expect(ingestQueue.add).not.toHaveBeenCalled();
      expect(historyQueue.add).not.toHaveBeenCalled();
    });

    it('messages for it plus an echo for another number: the bridge once and the echo job once', async () => {
      await deliver(payload(messages('999'), echoes('106')));
      expect(maestroQueue.add).toHaveBeenCalledTimes(1);
      expect(ingestQueue.add).toHaveBeenCalledTimes(1);
      const call = ingestCalls()[0];
      expect(call[0]).toBe('whatsapp-echoes');
      expect(changeOf(call)).toHaveLength(1);
    });

    it('a messages change for another number still goes to the inbox', async () => {
      await deliver(payload(messages('106')));
      expect(ingestQueue.add).toHaveBeenCalledTimes(1);
      expect(maestroQueue.add).not.toHaveBeenCalled();
    });

    it('an account_update (no phone number) never diverts', async () => {
      await deliver(payload(accountUpdate));
      expect(ingestQueue.add).toHaveBeenCalledTimes(1);
      expect(ingestCalls()[0][0]).toBe('whatsapp-account-update');
      expect(maestroQueue.add).not.toHaveBeenCalled();
    });
  });

  it('without a Maestro number configured nothing diverts', async () => {
    await deliver(payload(messages('999')));
    expect(maestroQueue.add).not.toHaveBeenCalled();
    expect(ingestQueue.add).toHaveBeenCalledTimes(1);
  });

  it('one failing add does not stop the other changes, and the webhook still resolves', async () => {
    ingestQueue.add.mockRejectedValueOnce(new Error('redis down'));
    await expect(
      deliver(payload(messages('106'), echoes('106'))),
    ).resolves.toBeDefined();
    expect(ingestQueue.add).toHaveBeenCalledTimes(2);
  });

  it('never reaches the network', async () => {
    await deliver(payload(messages('106'), history('106')));
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockUndiciCalls.n).toBe(0);
  });
});
