/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- the controller is built with Object.create and its collaborators are set by name */
import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { ChannelsController } from './channels.controller';

/**
 * `POST workspaces/:ws/complete-oauth` stores whatever account id and token the
 * caller sends, without asking the platform. For WhatsApp that is a hole:
 * inbound routing picks the oldest channel for a `phone_number_id`, so anyone
 * could squat a real business's number and receive its messages. WhatsApp
 * connects only through Embedded Signup / manual connect (both verify with
 * Meta), so this route refuses it unconditionally, for everyone.
 */
const WS = '11111111-1111-4111-8111-111111111111';

describe('ChannelsController.completeOAuth refuses WhatsApp', () => {
  function build() {
    const createChannel = jest.fn().mockResolvedValue({ id: 1 });
    const c: any = Object.create(ChannelsController.prototype);
    c.channelService = { createChannel };
    return { c, createChannel };
  }

  const dto = (platform: string) => ({
    platform,
    accountType: 'business',
    accountId: 'a-1',
    accountName: 'n',
    accessToken: 't',
  });

  it('refuses whatsapp with 400 WHATSAPP_CONNECT_ROUTE and creates nothing', async () => {
    const { c, createChannel } = build();
    const err = await c
      .completeOAuth(
        WS,
        { userId: 'u-1', email: 'a@b.test' },
        dto('whatsapp'),
      )
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toEqual({
      statusCode: 400,
      error: 'Bad Request',
      code: 'WHATSAPP_CONNECT_ROUTE',
      message: 'Connect WhatsApp from Channels.',
    });
    expect(createChannel).not.toHaveBeenCalled();
  });

  it('leaves every other platform unchanged', async () => {
    const { c, createChannel } = build();
    const body = dto('linkedin');
    const res = await c.completeOAuth(
      WS,
      { userId: 'u-1', email: 'a@b.test' },
      body,
    );
    expect(createChannel).toHaveBeenCalledTimes(1);
    expect(createChannel).toHaveBeenCalledWith(WS, 'u-1', body);
    expect(res).toEqual({ id: 1 });
  });
});
