import 'reflect-metadata';
import { HttpException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { FakeAgentApi } from '../../../../test/fakes/whatsapp-agent-api.fake';
import { decrypt } from '../../../common/utils/encryption.util';
import { ConnectWhatsAppAgentDto } from '../dto/bridge.dto';
import { WhatsAppAgentApiClient } from './agent-api.client';
import {
  WA_AGENT_ERRORS,
  WhatsAppAgentService,
  keyFingerprint,
} from './whatsapp-agent.service';
import type { WhatsAppAgentState } from './whatsapp-agent.repository';

const KEY = 'agent-key-connect';
const WS = '0b5b2f7e-8e0b-4c5c-9a52-6a0f3f8d7c11';

function state(over: Partial<WhatsAppAgentState> = {}): WhatsAppAgentState {
  return {
    id: 'row-1',
    linkId: 'link-1',
    status: 'awaiting_hello',
    profileName: null,
    connectedAt: new Date('2026-12-13T10:00:00Z'),
    lastInboundAt: null,
    lastErrorCode: null,
    ...over,
  };
}

describe('WhatsAppAgentService', () => {
  const ORIGINAL_ENV = process.env;
  let fake: FakeAgentApi;

  beforeEach(async () => {
    process.env = { ...ORIGINAL_ENV, ENCRYPTION_KEY: 'c'.repeat(64) };
    fake = await new FakeAgentApi().start();
  });
  afterEach(async () => {
    await fake.stop();
    process.env = ORIGINAL_ENV;
  });

  function build() {
    const repo = {
      findByFingerprint: jest.fn().mockResolvedValue(null),
      stateForUser: jest.fn().mockResolvedValue(null),
      connect: jest.fn<Promise<WhatsAppAgentState>, [Record<string, string>]>(
        () => Promise.resolve(state()),
      ),
      disconnect: jest.fn().mockResolvedValue(1),
    };
    const workspaces = { findOne: jest.fn().mockResolvedValue({ id: WS }) };
    const service = new WhatsAppAgentService(
      repo as never,
      new WhatsAppAgentApiClient({ baseUrl: fake.baseUrl }),
      workspaces as never,
    );
    return { service, repo, workspaces };
  }

  async function errorOf(p: Promise<unknown>) {
    const e = await p.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(HttpException);
    const ex = e as HttpException;
    return {
      status: ex.getStatus(),
      body: ex.getResponse() as { code?: string },
    };
  }

  it('a valid key: one validation call, stored encrypted, awaiting the hello', async () => {
    fake.addAgent(KEY);
    const t = build();
    const res = await t.service.connect('user-1', WS, `  ${KEY}  `);

    expect(res).toEqual({
      agent: {
        status: 'awaiting_hello',
        profileName: null,
        connectedAt: '2026-12-13T10:00:00.000Z',
        lastInboundAt: null,
        lastErrorCode: null,
      },
    });
    const polls = fake.polls(KEY);
    expect(polls).toHaveLength(1);
    expect(polls[0].query.get('offset')).toBe('0');
    expect(polls[0].query.get('timeout')).toBe('0');
    const stored = t.repo.connect.mock.calls[0][0];
    expect(stored.apiKeyEncrypted).not.toContain(KEY);
    expect(decrypt(stored.apiKeyEncrypted)).toBe(KEY);
    expect(stored.keyFingerprint).toBe(keyFingerprint(KEY));
    expect(stored).toMatchObject({ userId: 'user-1', workspaceId: WS });
  });

  it('checks workspace ownership first, like the Telegram link', async () => {
    fake.addAgent(KEY);
    const t = build();
    t.workspaces.findOne.mockRejectedValue(new NotFoundException());
    await expect(t.service.connect('user-1', WS, KEY)).rejects.toThrow(
      NotFoundException,
    );
    expect(t.workspaces.findOne).toHaveBeenCalledWith(WS, 'user-1');
    expect(fake.polls()).toHaveLength(0);
    expect(t.repo.connect).not.toHaveBeenCalled();
  });

  it('a key WhatsApp refuses (400 code 100) is a 422 WA_AGENT_KEY_INVALID', async () => {
    const t = build(); // no agent in the fake for this key
    const e = await errorOf(t.service.connect('user-1', WS, KEY));
    expect(e.status).toBe(422);
    expect(e.body.code).toBe(WA_AGENT_ERRORS.KEY_INVALID);
    expect(t.repo.connect).not.toHaveBeenCalled();
  });

  it('a 409 (another app polls it) is a 409 WA_AGENT_KEY_IN_USE', async () => {
    fake.addAgent(KEY);
    fake.failNext('updates', { status: 409, code: 1752041 });
    const t = build();
    const e = await errorOf(t.service.connect('user-1', WS, KEY));
    expect(e.status).toBe(409);
    expect(e.body.code).toBe(WA_AGENT_ERRORS.KEY_IN_USE);
  });

  it.each([
    [500, 2],
    [429, 130429],
  ])('a %s from WhatsApp is a 503 WA_AGENT_UNAVAILABLE', async (http, code) => {
    fake.addAgent(KEY);
    fake.failNext('updates', { status: http, code });
    const t = build();
    const e = await errorOf(t.service.connect('user-1', WS, KEY));
    expect(e.status).toBe(503);
    expect(e.body.code).toBe(WA_AGENT_ERRORS.UNAVAILABLE);
  });

  it('a key bound to ANOTHER account is a 409 WA_AGENT_KEY_TAKEN, never validated', async () => {
    fake.addAgent(KEY);
    const t = build();
    t.repo.findByFingerprint.mockResolvedValue({ userId: 'someone-else' });
    const e = await errorOf(t.service.connect('user-1', WS, KEY));
    expect(e.status).toBe(409);
    expect(e.body.code).toBe(WA_AGENT_ERRORS.KEY_TAKEN);
    expect(fake.polls()).toHaveLength(0);
    expect(t.repo.findByFingerprint).toHaveBeenCalledWith(keyFingerprint(KEY));
  });

  it('a race on the unique key index is the same 409', async () => {
    fake.addAgent(KEY);
    const t = build();
    t.repo.connect.mockRejectedValue(
      Object.assign(new Error('dup'), { code: '23505' }),
    );
    const e = await errorOf(t.service.connect('user-1', WS, KEY));
    expect(e.body.code).toBe(WA_AGENT_ERRORS.KEY_TAKEN);
  });

  it('the same live key again is idempotent and does not poll (no 409 on our own poller)', async () => {
    fake.addAgent(KEY);
    const t = build();
    t.repo.findByFingerprint.mockResolvedValue({ userId: 'user-1' });
    t.repo.stateForUser.mockResolvedValue(
      state({ status: 'active', profileName: 'Asad' }),
    );
    const res = await t.service.connect('user-1', WS, KEY);
    expect(res.agent.status).toBe('active');
    expect(fake.polls()).toHaveLength(0);
    expect(t.repo.connect).not.toHaveBeenCalled();
  });

  it('disconnect wipes through the repository and answers { agent: null }', async () => {
    const t = build();
    await expect(t.service.disconnect('user-1')).resolves.toEqual({
      agent: null,
    });
    expect(t.repo.disconnect).toHaveBeenCalledWith('user-1');
  });

  it('status never carries key material', async () => {
    const t = build();
    t.repo.stateForUser.mockResolvedValue(
      state({ status: 'broken', lastErrorCode: 100 }),
    );
    const res = await t.service.status('user-1');
    expect(res.agent).toMatchObject({ status: 'broken', lastErrorCode: 100 });
    expect(Object.keys(res.agent ?? {}).sort()).toEqual(
      [
        'connectedAt',
        'lastErrorCode',
        'lastInboundAt',
        'profileName',
        'status',
      ].sort(),
    );
  });
});

describe('ConnectWhatsAppAgentDto', () => {
  async function errors(body: Record<string, unknown>) {
    const dto = plainToInstance(ConnectWhatsAppAgentDto, body);
    const errs = await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    return { dto, props: errs.map((e) => e.property).sort() };
  }

  it('accepts a key with consent, trimmed', async () => {
    const r = await errors({
      workspaceId: WS,
      apiKey: '  abc123  ',
      acceptedTerms: true,
    });
    expect(r.props).toEqual([]);
    expect(r.dto.apiKey).toBe('abc123');
  });

  it.each([
    [
      'no consent',
      { workspaceId: WS, apiKey: 'k', acceptedTerms: false },
      ['acceptedTerms'],
    ],
    [
      'consent as a string',
      { workspaceId: WS, apiKey: 'k', acceptedTerms: 'true' },
      ['acceptedTerms'],
    ],
    [
      'an empty key',
      { workspaceId: WS, apiKey: '   ', acceptedTerms: true },
      ['apiKey'],
    ],
    [
      'a key with a space',
      { workspaceId: WS, apiKey: 'a b', acceptedTerms: true },
      ['apiKey'],
    ],
    [
      'a huge key',
      { workspaceId: WS, apiKey: 'k'.repeat(513), acceptedTerms: true },
      ['apiKey'],
    ],
    [
      'a non-uuid workspace',
      { workspaceId: 'ws-1', apiKey: 'k', acceptedTerms: true },
      ['workspaceId'],
    ],
    [
      'an extra field',
      { workspaceId: WS, apiKey: 'k', acceptedTerms: true, userId: 'x' },
      ['userId'],
    ],
  ])('rejects %s', async (_n, body, props) => {
    expect((await errors(body)).props).toEqual(props);
  });
});
