import { HttpException, NotFoundException } from '@nestjs/common';
import type { DbType } from '../../drizzle/db';
import type { ChannelService } from '../../channels/services/channel.service';
import type { WhatsAppService } from '../../channels/services/whatsapp.service';
import { MetaGraphError } from '../../channels/services/meta-graph';
import type { WhatsAppContactConsentsRepository } from '../repositories/whatsapp-contact-consents.repository';
import {
  HEALTH_CACHE_MAX,
  HEALTH_TTL_MS,
  WhatsAppNewMessageService,
} from './whatsapp-new-message.service';

// Nothing here may reach the network: Meta is a jest.fn, and both fetches are
// stubbed and counted.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));

const asType = <T>(impl: object): T => impl as unknown as T;

const CHANNEL = {
  id: 7,
  platform: 'whatsapp',
  platformAccountId: '106',
  metadata: { phoneNumberId: '106', displayPhoneNumber: '+1 555-078-3881' },
};

function build(health: jest.Mock) {
  const channels = {
    getWorkspaceChannels: jest.fn().mockResolvedValue([CHANNEL]),
    getAccessToken: jest.fn().mockResolvedValue('tok'),
  };
  const svc = new WhatsAppNewMessageService(
    asType<DbType>({}),
    asType<ChannelService>(channels),
    asType<WhatsAppService>({ getMessagingHealth: health }),
    asType<WhatsAppContactConsentsRepository>({}),
  );
  let t = 1_000_000;
  svc.now = () => t;
  return {
    svc,
    channels,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

const GREEN_250 = {
  qualityRating: 'GREEN',
  messagingLimit: 'TIER_250',
  limitFieldSupported: true,
};

let fetchSpy: jest.SpyInstance;
beforeEach(() => {
  mockUndiciCalls.n = 0;
  fetchSpy = jest
    .spyOn(global, 'fetch')
    .mockRejectedValue(new Error('fetch is stubbed in this spec'));
});
afterEach(() => {
  expect(mockUndiciCalls.n).toBe(0);
  expect(fetchSpy).not.toHaveBeenCalled();
  jest.restoreAllMocks();
});

describe('WhatsAppNewMessageService.health', () => {
  it('maps GREEN and TIER_250 to high quality and 250 a day', async () => {
    const { svc, channels } = build(jest.fn().mockResolvedValue(GREEN_250));
    const res = await svc.health('ws', 7);
    expect(res).toEqual({
      quality: { rating: 'GREEN', level: 'high' },
      limit: {
        tier: 'TIER_250',
        perDay: 250,
        isUnlimited: false,
        isSet: true,
      },
      limitAvailable: true,
      fetchedAt: new Date(1_000_000).toISOString(),
    });
    expect(channels.getWorkspaceChannels).toHaveBeenCalledWith('ws', {
      platform: 'whatsapp',
    });
    expect(channels.getAccessToken).toHaveBeenCalledWith(7, 'ws');
  });

  it('reads the number by its phone number id', async () => {
    const health = jest.fn().mockResolvedValue(GREEN_250);
    const { svc } = build(health);
    await svc.health('ws', 7);
    expect(health).toHaveBeenCalledWith('tok', '106');
  });

  it('a refused limit field is "not available", not "no limit"', async () => {
    const { svc } = build(
      jest.fn().mockResolvedValue({
        qualityRating: 'YELLOW',
        messagingLimit: null,
        limitFieldSupported: false,
      }),
    );
    const res = await svc.health('ws', 7);
    expect(res.limitAvailable).toBe(false);
    expect(res.limit).toBeNull();
    expect(res.quality).toEqual({ rating: 'YELLOW', level: 'medium' });
  });

  it('caches for 5 minutes, then reads Meta again', async () => {
    const health = jest.fn().mockResolvedValue(GREEN_250);
    const { svc, advance } = build(health);
    const first = await svc.health('ws', 7);
    advance(HEALTH_TTL_MS);
    expect(await svc.health('ws', 7)).toBe(first);
    expect(health).toHaveBeenCalledTimes(1);
    advance(1);
    await svc.health('ws', 7);
    expect(health).toHaveBeenCalledTimes(2);
  });

  it('a cache hit still checks the channel belongs to the workspace', async () => {
    const health = jest.fn().mockResolvedValue(GREEN_250);
    const { svc, channels } = build(health);
    await svc.health('ws', 7);
    channels.getWorkspaceChannels.mockResolvedValueOnce([]);
    await expect(svc.health('other-ws', 7)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(health).toHaveBeenCalledTimes(1);
  });

  it('a Meta failure is a 502 and is not cached', async () => {
    const health = jest
      .fn()
      .mockRejectedValueOnce(
        new MetaGraphError({
          message: 'Messaging health lookup failed (500)',
          code: 2,
          httpStatus: 500,
          subcode: null,
          type: null,
          userTitle: null,
          userMessage: null,
          fbtraceId: null,
        }),
      )
      .mockResolvedValueOnce(GREEN_250);
    const { svc } = build(health);

    const err: unknown = await svc.health('ws', 7).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(502);
    expect((err as HttpException).getResponse()).toEqual({
      code: 'PLATFORM_ERROR',
      message: 'Couldn’t load limits from Meta.',
    });

    const res = await svc.health('ws', 7);
    expect(res.limit?.perDay).toBe(250);
    expect(health).toHaveBeenCalledTimes(2);
  });

  it('a foreign channel is a 404 and Meta is not called', async () => {
    const health = jest.fn();
    const { svc } = build(health);
    await expect(svc.health('ws', 8)).rejects.toThrow(
      'Channel not found in workspace',
    );
    expect(health).not.toHaveBeenCalled();
  });

  it(`keeps at most ${HEALTH_CACHE_MAX} channels, dropping the oldest`, async () => {
    const health = jest.fn().mockResolvedValue(GREEN_250);
    const { svc, channels } = build(health);
    channels.getWorkspaceChannels.mockImplementation(() =>
      Promise.resolve(
        Array.from({ length: HEALTH_CACHE_MAX + 1 }, (_, n) => ({
          ...CHANNEL,
          id: n + 1,
        })),
      ),
    );
    for (let id = 1; id <= HEALTH_CACHE_MAX + 1; id++) {
      await svc.health('ws', id);
    }
    expect(health).toHaveBeenCalledTimes(HEALTH_CACHE_MAX + 1);
    // The newest is still cached; the first one was evicted.
    await svc.health('ws', HEALTH_CACHE_MAX + 1);
    expect(health).toHaveBeenCalledTimes(HEALTH_CACHE_MAX + 1);
    await svc.health('ws', 1);
    expect(health).toHaveBeenCalledTimes(HEALTH_CACHE_MAX + 2);
  });
});
