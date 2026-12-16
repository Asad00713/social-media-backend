import { HttpException } from '@nestjs/common';
import type { ChannelResponseDto } from '../channels/dto/channel.dto';
import type { ChannelService } from '../channels/services/channel.service';
import { WabaResolver } from './waba-resolver.service';

// No HTTP in this spec: ChannelService is a mock, so there is no fetch to stub.
// Undici is guarded anyway so a stray import of a Graph client fails loudly.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));

const WS = 'ws-1';

function channel(
  id: number,
  wabaId: string | undefined,
  extra: Partial<ChannelResponseDto> = {},
): ChannelResponseDto {
  return {
    id,
    workspaceId: WS,
    platform: 'whatsapp',
    platformAccountId: `phone-${id}`,
    isActive: true,
    metadata: wabaId === undefined ? {} : { wabaId },
    ...extra,
  } as ChannelResponseDto;
}

async function errorOf(p: Promise<unknown>): Promise<HttpException> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(HttpException);
  return err as HttpException;
}

describe('WabaResolver', () => {
  let getWorkspaceChannels: jest.Mock;
  let getAccessToken: jest.Mock;
  let resolver: WabaResolver;

  /** `active` answers the isActive query; `all` answers includeDisconnected. */
  function stub(active: ChannelResponseDto[], all = active) {
    getWorkspaceChannels.mockImplementation(
      (_ws: string, q: { isActive?: boolean; includeDisconnected?: boolean }) =>
        Promise.resolve(q.includeDisconnected ? all : active),
    );
  }

  beforeEach(() => {
    mockUndiciCalls.n = 0;
    getWorkspaceChannels = jest.fn();
    getAccessToken = jest.fn().mockResolvedValue('tok-4');
    resolver = new WabaResolver({
      getWorkspaceChannels,
      getAccessToken,
    } as unknown as ChannelService);
  });
  afterEach(() => {
    expect(mockUndiciCalls.n).toBe(0);
  });

  it('groups active channels by WABA, lowest id first', async () => {
    stub([channel(9, 'A'), channel(7, 'B'), channel(4, 'A')]);

    const out = await resolver.listWabas(WS);

    expect(out.map((g) => [g.wabaId, g.channels.map((c) => c.id)])).toEqual([
      ['A', [4, 9]],
      ['B', [7]],
    ]);
    expect(getWorkspaceChannels).toHaveBeenCalledWith(WS, {
      platform: 'whatsapp',
      isActive: true,
    });
  });

  it('acting channel = lowest id; token from getAccessToken(4, ws)', async () => {
    stub([channel(9, 'A'), channel(4, 'A'), channel(7, 'B')]);

    const acting = await resolver.resolveActing(WS, 'A');

    expect(acting).toEqual({
      channelId: 4,
      accessToken: 'tok-4',
      phoneNumberIds: ['phone-4', 'phone-9'],
    });
    expect(getAccessToken).toHaveBeenCalledTimes(1);
    expect(getAccessToken).toHaveBeenCalledWith(4, WS);
  });

  it('prefers metadata.phoneNumberId over platformAccountId', async () => {
    stub([
      channel(4, 'A', { metadata: { wabaId: 'A', phoneNumberId: 'pn-4' } }),
    ]);

    const acting = await resolver.resolveActing(WS, 'A');

    expect(acting.phoneNumberIds).toEqual(['pn-4']);
  });

  it('WABA with only a disconnected number → NO_ACTIVE_CHANNEL with details.wabaId', async () => {
    stub(
      [channel(7, 'B')],
      [channel(7, 'B'), channel(3, 'A', { isActive: false })],
    );

    const err = await errorOf(resolver.resolveActing(WS, 'A'));

    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({
      code: 'NO_ACTIVE_CHANNEL',
      details: { wabaId: 'A' },
    });
    expect(getWorkspaceChannels).toHaveBeenCalledWith(WS, {
      platform: 'whatsapp',
      includeDisconnected: true,
    });
    expect(getAccessToken).not.toHaveBeenCalled();
  });

  it('unknown WABA → WABA_NOT_FOUND', async () => {
    stub([channel(7, 'B')]);

    const err = await errorOf(resolver.resolveActing(WS, 'nope'));

    expect(err.getStatus()).toBe(404);
    expect(err.getResponse()).toMatchObject({ code: 'WABA_NOT_FOUND' });
    expect(getAccessToken).not.toHaveBeenCalled();
  });

  it('skips a channel with no metadata.wabaId', async () => {
    stub([
      channel(1, undefined),
      channel(2, 'A', { metadata: { wabaId: 42 } }),
      channel(5, 'A'),
    ]);

    const out = await resolver.listWabas(WS);

    expect(out.map((g) => [g.wabaId, g.channels.map((c) => c.id)])).toEqual([
      ['A', [5]],
    ]);
    // …and such a channel is no WABA's acting channel either.
    const acting = await resolver.resolveActing(WS, 'A');
    expect(acting.channelId).toBe(5);
  });

  it('a channel with no wabaId alone is not NO_ACTIVE_CHANNEL for any WABA', async () => {
    stub([], [channel(1, undefined)]);

    const err = await errorOf(resolver.resolveActing(WS, 'A'));

    expect(err.getResponse()).toMatchObject({ code: 'WABA_NOT_FOUND' });
  });
});
