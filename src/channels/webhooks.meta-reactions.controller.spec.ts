/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/unbound-method -- test doubles are loosely typed */

import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { WebhooksController } from './webhooks.controller';
import { InboxService } from '../inbox/inbox.service';
import { FacebookService } from './services/facebook.service';
import { InstagramService } from './services/instagram.service';
import { ChannelService } from './services/channel.service';
import { TemplateWebhooksService } from '../whatsapp-templates/template-webhooks.service';
import { WhatsAppDeliveryStatusService } from '../inbox/services/whatsapp-delivery-status.service';
import { MetaDmMediaService } from '../inbox/services/meta-dm-media.service';
import { InboxReactionsService } from '../inbox/services/inbox-reactions.service';
import { AvatarRehostService } from '../inbox/services/avatar-rehost.service';
import { QUEUES } from '../queue/queue.module';
import { metaReactionOf } from './utils/meta-reaction.util';

jest.mock('../drizzle/db', () => ({ db: {} }));

describe('metaReactionOf', () => {
  const ev = (reaction: unknown, sender: unknown = { id: 'psid' }) => ({
    sender,
    recipient: { id: 'page' },
    timestamp: 1766300000000,
    reaction,
  });

  it('reads react with its emoji, and unreact as a removal', () => {
    expect(
      metaReactionOf(
        ev({ mid: 'm_1', action: 'react', emoji: '😮', reaction: 'wow' }),
      ),
    ).toEqual({ mid: 'm_1', senderId: 'psid', emoji: '😮' });
    expect(
      metaReactionOf(ev({ mid: 'm_1', action: 'unreact', reaction: 'wow' })),
    ).toEqual({ mid: 'm_1', senderId: 'psid', emoji: null });
  });

  it('falls back to the label when a react carries no emoji', () => {
    expect(
      metaReactionOf(ev({ mid: 'm_1', action: 'react', reaction: 'love' })),
    ).toEqual({ mid: 'm_1', senderId: 'psid', emoji: '❤️' });
  });

  it('refuses junk', () => {
    for (const bad of [
      ev({ action: 'react', emoji: '👍' }),
      ev({ mid: 'm_1', action: 'react', emoji: '👍' }, {}),
      ev({ mid: 'm_1', action: 'poke', emoji: '👍' }),
      ev({ mid: 'm_1', action: 'react', reaction: 'other' }),
      ev('react'),
      ev(null),
      null,
      'x',
      { message: { mid: 'm_1', text: 'hi' } },
    ]) {
      expect(metaReactionOf(bad)).toBeNull();
    }
  });
});

describe('WebhooksController — Meta reactions', () => {
  let controller: WebhooksController;
  let inbox: Record<string, jest.Mock>;
  let reactions: { applyReaction: jest.Mock };

  beforeEach(async () => {
    inbox = {
      findChannelsByPlatformAccount: jest.fn().mockResolvedValue([
        { id: 7, workspaceId: 'ws-1', platformAccountId: 'page' },
        { id: 8, workspaceId: 'ws-2', platformAccountId: 'page' },
      ]),
      findInstagramChannelsByWebhookId: jest.fn().mockResolvedValue([]),
      upsertDm: jest.fn(),
    };
    reactions = { applyReaction: jest.fn().mockResolvedValue(true) };
    const queueNames = [
      QUEUES.LEAD_INTAKE,
      QUEUES.SLACK_INGEST,
      QUEUES.TELEGRAM_INGEST,
      QUEUES.WHATSAPP_INGEST,
      QUEUES.WHATSAPP_HISTORY,
      QUEUES.MAESTRO_BRIDGE,
    ];
    const moduleRef = await Test.createTestingModule({
      controllers: [WebhooksController],
      providers: [
        { provide: InboxService, useValue: inbox },
        { provide: FacebookService, useValue: {} },
        { provide: InstagramService, useValue: {} },
        { provide: ChannelService, useValue: {} },
        { provide: TemplateWebhooksService, useValue: {} },
        { provide: WhatsAppDeliveryStatusService, useValue: {} },
        { provide: MetaDmMediaService, useValue: {} },
        { provide: InboxReactionsService, useValue: reactions },
        { provide: AvatarRehostService, useValue: { rehost: jest.fn() } },
        ...queueNames.map((q) => ({
          provide: getQueueToken(q),
          useValue: { add: jest.fn() },
        })),
      ],
    }).compile();
    controller = moduleRef.get(WebhooksController);
  });

  const deliver = (
    source: 'facebook' | 'instagram',
    entry: Record<string, unknown>,
  ) =>
    (controller as any).processMetaWebhook(
      { object: source === 'facebook' ? 'page' : 'instagram', entry: [entry] },
      source,
    );

  it('a Messenger react lands on every workspace of the Page, under the user id', async () => {
    await deliver('facebook', {
      id: 'page',
      time: 1766300000,
      messaging: [
        {
          sender: { id: 'psid' },
          recipient: { id: 'page' },
          timestamp: 1766300000000,
          reaction: { mid: 'm_1', action: 'react', emoji: '👍' },
        },
      ],
    });
    expect(inbox.upsertDm).not.toHaveBeenCalled();
    expect(reactions.applyReaction.mock.calls).toEqual([
      [
        {
          channelId: 7,
          targetPlatformItemId: 'm_1',
          actorKey: 'psid',
          emoji: '👍',
        },
      ],
      [
        {
          channelId: 8,
          targetPlatformItemId: 'm_1',
          actorKey: 'psid',
          emoji: '👍',
        },
      ],
    ]);
  });

  it('unreact clears that user only (emoji null)', async () => {
    await deliver('facebook', {
      id: 'page',
      messaging: [
        {
          sender: { id: 'psid' },
          recipient: { id: 'page' },
          reaction: { mid: 'm_1', action: 'unreact', reaction: 'like' },
        },
      ],
    });
    expect(reactions.applyReaction).toHaveBeenCalledWith(
      expect.objectContaining({ actorKey: 'psid', emoji: null }),
    );
  });

  it("the Page's own reaction is ours ('me')", async () => {
    await deliver('facebook', {
      id: 'page',
      messaging: [
        {
          sender: { id: 'page' },
          recipient: { id: 'psid' },
          reaction: { mid: 'm_1', action: 'react', emoji: '❤️' },
        },
      ],
    });
    expect(reactions.applyReaction).toHaveBeenCalledWith(
      expect.objectContaining({ actorKey: 'me', emoji: '❤️' }),
    );
  });

  it('an Instagram reaction delivered as a message_reactions change is applied too', async () => {
    inbox.findChannelsByPlatformAccount.mockResolvedValue([]);
    inbox.findInstagramChannelsByWebhookId.mockResolvedValue([
      { id: 9, workspaceId: 'ws-1', platformAccountId: 'ig-app-id' },
    ]);
    await deliver('instagram', {
      id: 'ig-webhook-id',
      changes: [
        {
          field: 'message_reactions',
          value: {
            sender: { id: 'igsid' },
            recipient: { id: 'ig-webhook-id' },
            reaction: { mid: 'ig_m', action: 'react', emoji: '😂' },
          },
        },
      ],
    });
    expect(reactions.applyReaction).toHaveBeenCalledWith({
      channelId: 9,
      targetPlatformItemId: 'ig_m',
      actorKey: 'igsid',
      emoji: '😂',
    });
  });

  it('an unreadable reaction applies nothing and stores nothing', async () => {
    await deliver('facebook', {
      id: 'page',
      messaging: [
        {
          sender: { id: 'psid' },
          recipient: { id: 'page' },
          reaction: { action: 'react', emoji: '👍' },
        },
      ],
    });
    expect(reactions.applyReaction).not.toHaveBeenCalled();
    expect(inbox.upsertDm).not.toHaveBeenCalled();
  });
});
