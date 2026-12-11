/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument -- the controller is built with Object.create and its private collaborators are set by name */
import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { ChannelsController } from './channels.controller';

/**
 * `POST /channels/workspaces/:ws/threads/connect` takes a Threads token from
 * the client and stores it. A client can only hold a SHORT-lived token (the
 * long-lived swap needs the app secret), so storing it as-is made a channel
 * that died within the hour, with no expiry for the renewal cron to act on.
 */

const WS = '11111111-1111-4111-8111-111111111111';
const USER = { userId: '22222222-2222-4222-8222-222222222222', email: 'u@t' };
const SHORT = 'SHORT-LIVED-threads-token-111';
const LONG = 'LONG-LIVED-threads-token-222';

function build(exchange: jest.Mock) {
  const c: any = Object.create(ChannelsController.prototype);
  c.oauthService = { exchangeForLongLivedThreadsToken: exchange };
  c.threadsService = {
    getUserProfile: jest.fn().mockResolvedValue({
      id: 't-1',
      username: 'cafe',
      name: 'Cafe',
      profilePictureUrl: null,
      biography: null,
      threadsProfileUrl: null,
    }),
  };
  c.channelService = {
    createChannel: jest.fn().mockResolvedValue({ id: 5, platform: 'threads' }),
  };
  return c;
}

describe('ChannelsController.connectThreads', () => {
  it('stores the long-lived token and its expiry, not the client’s 1-hour token', async () => {
    const exchange = jest
      .fn()
      .mockResolvedValue({ accessToken: LONG, expiresIn: 5183944 });
    const c = build(exchange);
    const before = Date.now();

    await c.connectThreads(WS, USER, { accessToken: SHORT });

    expect(exchange).toHaveBeenCalledWith(SHORT);
    expect(c.threadsService.getUserProfile).toHaveBeenCalledWith(LONG);
    const dto = c.channelService.createChannel.mock.calls[0][2];
    expect(dto.accessToken).toBe(LONG);
    const expiresAt = new Date(dto.tokenExpiresAt).getTime();
    expect(expiresAt).toBeGreaterThanOrEqual(before + 5183944 * 1000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 5183944 * 1000);
  });

  it('fails, storing nothing, when the exchange fails', async () => {
    const exchange = jest
      .fn()
      .mockRejectedValue(new BadRequestException('Session has expired'));
    const c = build(exchange);

    await expect(
      c.connectThreads(WS, USER, { accessToken: SHORT }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(c.channelService.createChannel).not.toHaveBeenCalled();
  });
});
