import type { ConfigService } from '@nestjs/config';
import { FakeAgentApi } from '../../../../test/fakes/whatsapp-agent-api.fake';
import { InMemoryAgentCoordinationStore } from '../../../../test/fakes/agent-coordination.fake';
import { encrypt } from '../../../common/utils/encryption.util';
import {
  MaestroBridgeProcessor,
  BRIDGE_WELCOME_TEXT,
} from './maestro-bridge.processor';
import {
  MAESTRO_BRIDGE_COMING_SOON_TEXT,
  MaestroLaunch,
} from '../../maestro-launch';
import { WhatsAppAgentApiClient } from '../whatsapp-agent/agent-api.client';
import { AgentSendLimiter } from '../whatsapp-agent/agent-send-limiter';
import {
  WA_AGENT_UNSUPPORTED_REPLY,
  WhatsAppAgentTransport,
} from '../whatsapp-agent/whatsapp-agent.transport';
import type { WhatsAppAgentJobData } from '../whatsapp-agent/agent-poller.supervisor';

const KEY = 'agent-key-proc';
const CREATOR = 'user:50972923564215';

type BridgeJob = Parameters<MaestroBridgeProcessor['process']>[0];

function job(data: WhatsAppAgentJobData): BridgeJob {
  return { data } as unknown as BridgeJob;
}

let seq = 0;
function textJob(body: string, from = CREATOR): WhatsAppAgentJobData {
  seq += 1;
  return {
    channel: 'whatsapp-agent',
    agentRowId: 'row-1',
    profileName: 'Asad',
    message: {
      from,
      id: `wamid.in.${seq}`,
      timestamp: String(Math.floor(Date.now() / 1000)),
      type: 'text',
      text: { body },
    },
  };
}

function mediaJob(type: string): WhatsAppAgentJobData {
  const j = textJob('');
  j.message = {
    from: CREATOR,
    id: j.message.id,
    timestamp: j.message.timestamp,
    type,
    [type]: { id: 'media-1', mime_type: 'image/jpeg' },
  };
  return j;
}

describe('MaestroBridgeProcessor: WhatsApp agent transport', () => {
  const ORIGINAL_ENV = process.env;
  let fake: FakeAgentApi;

  beforeEach(async () => {
    process.env = { ...ORIGINAL_ENV, ENCRYPTION_KEY: 'b'.repeat(64) };
    fake = await new FakeAgentApi().start();
    fake.addAgent(KEY, { creator: CREATOR });
  });

  afterEach(async () => {
    await fake.stop();
    process.env = ORIGINAL_ENV;
  });

  function build(
    opts: {
      enabled?: string;
      testers?: string;
      status?: string;
      answer?: { text: string; question?: unknown; media?: unknown };
    } = {},
  ) {
    const env: Record<string, string | undefined> = {
      MAESTRO_ENABLED: opts.enabled ?? 'true',
      MAESTRO_TESTER_EMAILS: opts.testers,
    };
    const config = { get: (k: string) => env[k] } as unknown as ConfigService;
    const link = {
      id: 'link-wa',
      userId: 'user-1',
      channel: 'whatsapp',
      externalId: 'wa-agent:row-1',
      defaultWorkspaceId: 'ws-1',
      metadata: {} as Record<string, unknown>,
    };
    const row = {
      id: 'row-1',
      linkId: 'link-wa',
      userId: 'user-1',
      apiKeyEncrypted: encrypt(KEY),
      status: opts.status ?? 'awaiting_hello',
    };
    const repo = {
      findById: jest.fn(() => Promise.resolve(row)),
      recordInbound: jest.fn(() => {
        const firstHello = row.status === 'awaiting_hello';
        row.status = 'active';
        return Promise.resolve({ firstHello });
      }),
    };
    const links = {
      findLink: jest.fn((_c: string, ext: string) =>
        Promise.resolve(ext === 'wa-agent:row-1' ? link : null),
      ),
      getThread: jest.fn().mockResolvedValue(null),
      touchThread: jest.fn(),
      setThreadConversation: jest.fn().mockResolvedValue(undefined),
      setPending: jest.fn((_id: string, p: unknown) => {
        link.metadata = p ? { pending: p } : {};
        return Promise.resolve();
      }),
      resetThread: jest.fn().mockResolvedValue(undefined),
      setDefaultWorkspace: jest.fn().mockResolvedValue(undefined),
      verifyLinkToken: jest.fn(),
      upsertLink: jest.fn(),
    };
    const maestro = {
      createConversation: jest.fn().mockResolvedValue({ id: 'conv-1' }),
      runHeadlessTurn: jest
        .fn()
        .mockResolvedValue(opts.answer ?? { text: 'agent answer' }),
    };
    const users = {
      findOne: jest
        .fn()
        .mockResolvedValue({ id: 'user-1', email: 'tester@x.test' }),
    };
    const workspaces = {
      findAllByUser: jest.fn().mockResolvedValue([
        { id: 'ws-1', name: 'Alpha' },
        { id: 'ws-2', name: 'Beta' },
      ]),
    };
    const events = { emit: jest.fn() };
    const telegram = { forToken: jest.fn() };
    const whatsapp = { sendText: jest.fn() };
    const transport = new WhatsAppAgentTransport(
      repo as never,
      new WhatsAppAgentApiClient({ baseUrl: fake.baseUrl }),
      new AgentSendLimiter(new InMemoryAgentCoordinationStore()),
      links as never,
      users as never,
    );
    transport.backoffMs = () => 5;
    const processor = new MaestroBridgeProcessor(
      links as never,
      maestro as never,
      telegram as never,
      whatsapp as never,
      workspaces as never,
      events as never,
      config,
      new MaestroLaunch(config),
      users as never,
      transport,
    );
    return {
      processor,
      repo,
      links,
      maestro,
      users,
      events,
      whatsapp,
      telegram,
      row,
      link,
    };
  }

  const sent = () => fake.sentTo(KEY).map((s) => s.body);

  it('a text runs the turn with sourceChannel "whatsapp" and relays the answer', async () => {
    const t = build({ status: 'active' });
    await t.processor.process(job(textJob('what is in my inbox?')));

    expect(t.maestro.runHeadlessTurn).toHaveBeenCalledTimes(1);
    expect(t.maestro.runHeadlessTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'what is in my inbox?',
        userId: 'user-1',
        sourceChannel: 'whatsapp',
        confirmBeforeSend: true,
      }),
    );
    expect(sent()).toEqual(['agent answer']);
    expect(fake.sentTo(KEY)[0].to).toBe(CREATOR);
    // The old Cloud API path is not used.
    expect(t.whatsapp.sendText).not.toHaveBeenCalled();
  });

  it('the live web-chat nudge names the channel "whatsapp" (the source icon)', async () => {
    const t = build({ status: 'active' });
    t.maestro.runHeadlessTurn.mockImplementation(
      (p: { onUserMessagePersisted?: () => void }) => {
        p.onUserMessagePersisted?.();
        return Promise.resolve({ text: 'ok' });
      },
    );
    await t.processor.process(job(textJob('hi')));
    const channels = t.events.emit.mock.calls.map(
      (c: unknown[]) => (c[2] as { channel: string }).channel,
    );
    expect(channels).toEqual(['whatsapp', 'whatsapp']);
  });

  it('the first message gets the welcome, then the answer', async () => {
    const t = build();
    await t.processor.process(job(textJob('hi')));
    expect(sent()).toEqual([BRIDGE_WELCOME_TEXT, 'agent answer']);
    await t.processor.process(job(textJob('again')));
    expect(sent()).toEqual([
      BRIDGE_WELCOME_TEXT,
      'agent answer',
      'agent answer',
    ]);
  });

  it('marks the message read with a typing indicator before answering', async () => {
    const t = build({ status: 'active' });
    const j = textJob('hi');
    await t.processor.process(job(j));
    expect(fake.agents.get(KEY)?.statuses).toContainEqual({
      messageId: j.message.id,
      typing: true,
    });
  });

  it('/new starts a fresh session; /switch lists workspaces; "2" switches', async () => {
    const t = build({ status: 'active' });
    await t.processor.process(job(textJob('/new')));
    expect(t.links.resetThread).toHaveBeenCalledWith('user-1', 'ws-1');

    await t.processor.process(job(textJob('/switch')));
    expect(sent().at(-1)).toBe(
      'Which workspace should I act on?\n\n1. Alpha\n2. Beta\n\nReply with the number.',
    );
    await t.processor.process(job(textJob('2')));
    expect(t.links.setDefaultWorkspace).toHaveBeenCalledWith('link-wa', 'ws-2');
    expect(sent().at(-1)).toBe('✅ Switched to Beta. Send me anything.');
    expect(t.maestro.runHeadlessTurn).not.toHaveBeenCalled();
  });

  it('a numbered reply to a confirm question feeds the option back as a turn', async () => {
    const t = build({
      status: 'active',
      answer: {
        text: 'Ready to post.',
        question: {
          questions: [
            { question: 'Publish now?', options: ['Yes, publish', 'No'] },
          ],
        },
      },
    });
    await t.processor.process(job(textJob('draft and publish')));
    expect(sent().at(-1)).toContain('1. Yes, publish');
    t.maestro.runHeadlessTurn.mockResolvedValue({ text: 'Published.' });
    await t.processor.process(job(textJob('1')));
    expect(t.maestro.runHeadlessTurn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: 'Yes, publish',
        sourceChannel: 'whatsapp',
      }),
    );
  });

  it('splits a reply over 4096 characters into ordered messages', async () => {
    const para = 'x'.repeat(3000);
    const t = build({
      status: 'active',
      answer: { text: `${para}\n\n${para}` },
    });
    await t.processor.process(job(textJob('long please')));
    expect(sent()).toEqual([para, para]);
  });

  it('a user Maestro is not open for gets only the coming-soon line', async () => {
    const t = build({ enabled: 'false', testers: 'someone@else.test' });
    await t.processor.process(job(textJob('hi')));
    expect(sent()).toEqual([MAESTRO_BRIDGE_COMING_SOON_TEXT]);
    expect(t.maestro.runHeadlessTurn).not.toHaveBeenCalled();
    expect(t.repo.recordInbound).not.toHaveBeenCalled();
    expect(t.row.status).toBe('awaiting_hello');
  });

  it('a listed tester passes while Maestro is off for everyone else', async () => {
    const t = build({
      enabled: 'false',
      testers: 'Tester@X.test',
      status: 'active',
    });
    await t.processor.process(job(textJob('hi')));
    expect(t.maestro.runHeadlessTurn).toHaveBeenCalledTimes(1);
  });

  // Media types are covered in maestro-bridge.processor.whatsapp-agent-media.spec.ts.
  it.each(['location', 'unsupported'])(
    'a %s message gets the fixed line and no turn',
    async (type) => {
      const t = build({ status: 'active' });
      await t.processor.process(job(mediaJob(type)));
      expect(sent()).toEqual([WA_AGENT_UNSUPPORTED_REPLY]);
      expect(t.maestro.runHeadlessTurn).not.toHaveBeenCalled();
      expect(t.maestro.createConversation).not.toHaveBeenCalled();
    },
  );

  it('a reaction is ignored', async () => {
    const t = build({ status: 'active' });
    await t.processor.process(job(mediaJob('reaction')));
    expect(sent()).toEqual([]);
    expect(t.maestro.runHeadlessTurn).not.toHaveBeenCalled();
  });

  it('replies to the latest from when the creator id changed', async () => {
    fake.agents.get(KEY)!.creator = 'user:999';
    const t = build({ status: 'active' });
    await t.processor.process(job(textJob('hi', 'user:999')));
    expect(fake.sentTo(KEY).map((s) => s.to)).toEqual(['user:999']);
    expect(t.repo.recordInbound).toHaveBeenCalledWith('row-1', {
      from: 'user:999',
      profileName: 'Asad',
    });
  });

  it('a 500 on send is not resent (it may have been delivered) and never throws', async () => {
    const t = build({ status: 'active' });
    fake.failNext('messages', { status: 500, code: 2 });
    await expect(
      t.processor.process(job(textJob('hi'))),
    ).resolves.toBeUndefined();
    const attempts = fake.requests.filter((r) => r.route === 'messages');
    expect(attempts).toHaveLength(1);
    expect(t.maestro.runHeadlessTurn).toHaveBeenCalledTimes(1);
  });

  it('a 429 or 503 on send is resent: WhatsApp did not send it', async () => {
    const t = build({ status: 'active' });
    fake.failNext('messages', { status: 429, code: 130429 });
    fake.failNext('messages', { status: 503, code: 131016 });
    await t.processor.process(job(textJob('hi')));
    expect(sent()).toEqual(['agent answer']);
    expect(fake.requests.filter((r) => r.route === 'messages')).toHaveLength(3);
  });

  it.each(['broken', 'disconnected'])(
    'a %s connection drops the job silently',
    async (status) => {
      const t = build({ status });
      await t.processor.process(job(textJob('hi')));
      expect(sent()).toEqual([]);
      expect(t.maestro.runHeadlessTurn).not.toHaveBeenCalled();
    },
  );

  it('a revoked link drops the job silently', async () => {
    const t = build({ status: 'active' });
    t.links.findLink.mockResolvedValue(null);
    await t.processor.process(job(textJob('hi')));
    expect(sent()).toEqual([]);
  });
});
