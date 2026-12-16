// No real request may leave this spec: both fetches are stubbed.
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: jest.fn(() =>
    Promise.reject(new Error('undici fetch is stubbed in this spec')),
  ),
}));

import { HttpException } from '@nestjs/common';
import type { ChannelResponseDto } from '../../channels/dto/channel.dto';
import { TemplateGraphClient } from '../meta/template-graph.client';
import type { WabaResolver } from '../waba-resolver.service';
import { templateError } from '../whatsapp-template-errors';
import {
  READINESS_TTL_MS,
  TemplateReadinessService,
} from './template-readiness.service';

const WS = '11111111-1111-4111-8111-111111111111';
const OTHER_WS = '22222222-2222-4222-8222-222222222222';
const WABA = '1234';
const OTHER_WABA = '9999';
const TOKEN = 'EAAG-acting-token';

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

/** Meta's error body for a permission problem (any code reads as unknown). */
const metaError = (code: number, status = 400) =>
  reply(
    {
      error: {
        message: 'Unsupported get request',
        code,
        type: 'OAuthException',
      },
    },
    status,
  );

function channel(
  id: number,
  wabaId: string,
  phoneNumberId: string,
  displayPhoneNumber?: string,
): ChannelResponseDto {
  return {
    id,
    platform: 'whatsapp',
    platformAccountId: phoneNumberId,
    metadata: { wabaId, phoneNumberId, displayPhoneNumber },
  } as unknown as ChannelResponseDto;
}

const NUMBER_41 = channel(41, WABA, '7001', '+1 555 0134');
const NUMBER_44 = channel(44, WABA, '7004', '+1 555 0177');
const ELSEWHERE = channel(50, OTHER_WABA, '7050', '+44 20 7946 0000');

type Answer = () => Response | Promise<Response>;

describe('TemplateReadinessService', () => {
  let calls: { url: URL; init: RequestInit }[];
  let answers: {
    catalogs: Answer;
    flows: Answer;
    settings: Record<string, Answer>;
  };
  let resolver: {
    resolveActing: jest.Mock;
    listWabas: jest.Mock;
  };
  let service: TemplateReadinessService;

  const graphCalls = () => calls.length;
  const settingsCalls = () =>
    calls
      .filter((c) => c.url.pathname.endsWith('/settings'))
      .map((c) => c.url.pathname.split('/').slice(-2)[0]);

  beforeEach(() => {
    calls = [];
    answers = {
      catalogs: () => reply({ data: [{ id: 'c1', name: 'Daybreak beans' }] }),
      flows: () => reply({ data: [] }),
      settings: {
        '7001': () => reply({ calling: { status: 'ENABLED' } }),
        '7004': () => reply({ calling: { status: 'DISABLED' } }),
      },
    };
    jest
      .spyOn(global, 'fetch')
      .mockImplementation((input: unknown, init?: RequestInit) => {
        const url = new URL(String(input));
        calls.push({ url, init: init ?? {} });
        const parts = url.pathname.split('/');
        const [id, edge] = parts.slice(-2);
        if (id === WABA && edge === 'product_catalogs') {
          return Promise.resolve(answers.catalogs());
        }
        if (id === WABA && edge === 'flows') {
          return Promise.resolve(answers.flows());
        }
        if (edge === 'settings' && answers.settings[id]) {
          return Promise.resolve(answers.settings[id]());
        }
        return Promise.reject(new Error(`unexpected fetch ${url.href}`));
      });
    resolver = {
      resolveActing: jest.fn().mockResolvedValue({
        channelId: 41,
        accessToken: TOKEN,
        phoneNumberIds: ['7001', '7004'],
      }),
      listWabas: jest.fn().mockResolvedValue([
        { wabaId: WABA, channels: [NUMBER_41, NUMBER_44] },
        { wabaId: OTHER_WABA, channels: [ELSEWHERE] },
      ]),
    };
    service = new TemplateReadinessService(
      resolver as unknown as WabaResolver,
      new TemplateGraphClient(),
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('asks Meta with the acting channel’s token', async () => {
    await service.get(WS, WABA);
    expect(resolver.resolveActing).toHaveBeenCalledWith(WS, WABA);
    expect(graphCalls()).toBeGreaterThan(0);
    for (const c of calls) {
      expect((c.init.headers as Record<string, string>).Authorization).toBe(
        `Bearer ${TOKEN}`,
      );
    }
  });

  describe('catalogue', () => {
    it('a catalogue is connected: its id and name', async () => {
      const r = await service.get(WS, WABA);
      expect(r.catalog).toEqual({
        state: 'connected',
        catalogId: 'c1',
        name: 'Daybreak beans',
      });
    });

    it('none is missing', async () => {
      answers.catalogs = () => reply({ data: [] });
      expect((await service.get(WS, WABA)).catalog).toEqual({
        state: 'missing',
      });
    });

    it.each([
      ['a permission error (200)', () => metaError(200, 403)],
      ['an unsupported request (100)', () => metaError(100)],
      ['an OAuth error (190)', () => metaError(190, 401)],
    ])('%s is unknown', async (_label, answer: Answer) => {
      answers.catalogs = answer;
      expect((await service.get(WS, WABA)).catalog).toEqual({
        state: 'unknown',
      });
    });

    it('no answer at all is unknown', async () => {
      answers.catalogs = () => Promise.reject(new TypeError('fetch failed'));
      expect((await service.get(WS, WABA)).catalog).toEqual({
        state: 'unknown',
      });
    });
  });

  describe('Flows', () => {
    it('keeps only the published ones', async () => {
      answers.flows = () =>
        reply({
          data: [
            {
              id: 'f1',
              name: 'Table booking',
              status: 'PUBLISHED',
              categories: ['APPOINTMENT_BOOKING'],
            },
            { id: 'f2', name: 'Draft survey', status: 'DRAFT', categories: [] },
            {
              id: 'f3',
              name: 'Old form',
              status: 'DEPRECATED',
              categories: ['SURVEY'],
            },
          ],
        });
      expect((await service.get(WS, WABA)).flows).toEqual({
        state: 'ok',
        published: [
          {
            id: 'f1',
            name: 'Table booking',
            categories: ['APPOINTMENT_BOOKING'],
          },
        ],
      });
    });

    it('none published is none', async () => {
      answers.flows = () =>
        reply({
          data: [{ id: 'f2', name: 'Draft', status: 'DRAFT', categories: [] }],
        });
      expect((await service.get(WS, WABA)).flows).toEqual({
        state: 'none',
        published: [],
      });
    });

    it('an error is unknown', async () => {
      answers.flows = () => metaError(200, 403);
      expect((await service.get(WS, WABA)).flows).toEqual({
        state: 'unknown',
        published: [],
      });
    });
  });

  describe('Calling', () => {
    it('one entry per active number of this WABA, in channel order', async () => {
      const r = await service.get(WS, WABA);
      expect(r.calling).toEqual([
        { channelId: 41, displayPhoneNumber: '+1 555 0134', state: 'enabled' },
        { channelId: 44, displayPhoneNumber: '+1 555 0177', state: 'disabled' },
      ]);
    });

    it('never lists or asks about a number of another WABA', async () => {
      const r = await service.get(WS, WABA);
      expect(r.calling.map((c) => c.channelId)).not.toContain(50);
      expect(settingsCalls().sort()).toEqual(['7001', '7004']);
    });

    it.each([
      ['no calling status', () => reply({ calling: {} })],
      ['no calling block', () => reply({})],
      ['a status we do not know', () => reply({ calling: { status: 'NEW' } })],
      ['an error', () => metaError(100)],
    ])('%s is unknown, for that number only', async (_l, answer: Answer) => {
      answers.settings['7004'] = answer;
      const r = await service.get(WS, WABA);
      expect(r.calling).toEqual([
        { channelId: 41, displayPhoneNumber: '+1 555 0134', state: 'enabled' },
        { channelId: 44, displayPhoneNumber: '+1 555 0177', state: 'unknown' },
      ]);
    });

    it('a number without a display number shows its id', async () => {
      resolver.listWabas.mockResolvedValue([
        { wabaId: WABA, channels: [channel(41, WABA, '7001')] },
      ]);
      expect((await service.get(WS, WABA)).calling).toEqual([
        { channelId: 41, displayPhoneNumber: '7001', state: 'enabled' },
      ]);
    });
  });

  it('each lookup fails on its own', async () => {
    answers.catalogs = () => metaError(200, 403);
    answers.flows = () =>
      reply({
        data: [
          { id: 'f1', name: 'Booking', status: 'PUBLISHED', categories: [] },
        ],
      });
    const r = await service.get(WS, WABA);
    expect(r.catalog.state).toBe('unknown');
    expect(r.flows.state).toBe('ok');
    expect(r.calling.map((c) => c.state)).toEqual(['enabled', 'disabled']);
  });

  it('a WABA the workspace does not have is the resolver’s error, nothing asked, nothing cached', async () => {
    resolver.resolveActing.mockRejectedValueOnce(
      templateError('WABA_NOT_FOUND'),
    );
    const err = await service.get(WS, WABA).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(404);
    expect((err as HttpException).getResponse()).toMatchObject({
      code: 'WABA_NOT_FOUND',
    });
    expect(graphCalls()).toBe(0);
    await service.get(WS, WABA);
    expect(graphCalls()).toBeGreaterThan(0);
  });

  describe('cache (60 s per WABA)', () => {
    /** Only the clock is faked; promises and streams keep running. */
    const fakeClock = () =>
      jest.useFakeTimers({
        now: new Date('2026-12-15T10:00:00Z'),
        doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
      });

    it('is one minute', () => {
      expect(READINESS_TTL_MS).toBe(60_000);
    });

    it('a second call within 60 s asks Meta nothing', async () => {
      fakeClock();
      const first = await service.get(WS, WABA);
      const n = graphCalls();
      jest.setSystemTime(Date.now() + READINESS_TTL_MS - 1);
      await expect(service.get(WS, WABA)).resolves.toEqual(first);
      expect(graphCalls()).toBe(n);
      expect(resolver.resolveActing).toHaveBeenCalledTimes(1);
    });

    it('fresh asks Meta again and refreshes the cache', async () => {
      fakeClock();
      await service.get(WS, WABA);
      const n = graphCalls();
      answers.catalogs = () => reply({ data: [] });
      const fresh = await service.get(WS, WABA, { fresh: true });
      expect(graphCalls()).toBeGreaterThan(n);
      expect(fresh.catalog).toEqual({ state: 'missing' });
      const after = graphCalls();
      await expect(service.get(WS, WABA)).resolves.toEqual(fresh);
      expect(graphCalls()).toBe(after);
    });

    it('after 60 s it asks again', async () => {
      fakeClock();
      await service.get(WS, WABA);
      const n = graphCalls();
      jest.setSystemTime(Date.now() + READINESS_TTL_MS);
      await service.get(WS, WABA);
      expect(graphCalls()).toBeGreaterThan(n);
    });

    it('is kept per workspace and per WABA', async () => {
      await service.get(WS, WABA);
      const n = graphCalls();
      await service.get(OTHER_WS, WABA);
      expect(graphCalls()).toBeGreaterThan(n);
      expect(resolver.resolveActing).toHaveBeenLastCalledWith(OTHER_WS, WABA);
    });
  });
});
