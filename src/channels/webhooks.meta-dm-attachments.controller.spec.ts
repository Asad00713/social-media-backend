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
import { db } from '../drizzle/db';

jest.mock('../drizzle/db', () => ({
  db: { query: { inboxItems: { findFirst: jest.fn() } } },
}));

const findFirst = db.query.inboxItems.findFirst as unknown as jest.Mock;

/**
 * A Messenger / Instagram DM keeps its files: they are stored with Meta's URL
 * at once and one rehost job per message copies them to R2.
 */
describe('WebhooksController — Meta DM attachments', () => {
  let controller: WebhooksController;
  let inbox: Record<string, jest.Mock>;
  let mediaQueue: { add: jest.Mock };

  beforeEach(async () => {
    findFirst.mockReset().mockResolvedValue(undefined);
    mediaQueue = { add: jest.fn().mockResolvedValue(undefined) };
    inbox = {
      findChannelsByPlatformAccount: jest
        .fn()
        .mockResolvedValue([
          { id: 7, workspaceId: 'ws-1', platformAccountId: 'page' },
        ]),
      upsertDm: jest.fn().mockResolvedValue({ id: 'item-1' }),
    };
    const r2 = {
      isOwnPublicUrl: (url: string) => url.startsWith('https://media.test/'),
    };
    const queueNames = [
      QUEUES.LEAD_INTAKE,
      QUEUES.SLACK_INGEST,
      QUEUES.TELEGRAM_INGEST,
      QUEUES.WHATSAPP_INGEST,
      QUEUES.WHATSAPP_HISTORY,
      QUEUES.WHATSAPP_CAMPAIGN_SIGNALS,
      QUEUES.MAESTRO_BRIDGE,
    ];
    const moduleRef = await Test.createTestingModule({
      controllers: [WebhooksController],
      providers: [
        { provide: InboxService, useValue: inbox },
        {
          provide: FacebookService,
          useValue: {
            getMessengerUserProfile: jest.fn().mockResolvedValue(null),
          },
        },
        { provide: InstagramService, useValue: {} },
        {
          provide: ChannelService,
          useValue: { getAccessToken: jest.fn().mockResolvedValue('tok') },
        },
        { provide: TemplateWebhooksService, useValue: {} },
        { provide: WhatsAppDeliveryStatusService, useValue: {} },
        { provide: InboxReactionsService, useValue: {} },
        { provide: AvatarRehostService, useValue: { rehost: jest.fn() } },
        {
          provide: MetaDmMediaService,
          useValue: new MetaDmMediaService(mediaQueue as any, r2 as any),
        },
        ...queueNames.map((q) => ({
          provide: getQueueToken(q),
          useValue: { add: jest.fn() },
        })),
      ],
    }).compile();
    controller = moduleRef.get(WebhooksController);
  });

  const ingest = (message: Record<string, unknown>) =>
    (controller as any).ingestMetaMessagingEvent(
      'facebook',
      'page',
      {
        sender: { id: 'psid' },
        recipient: { id: 'page' },
        timestamp: 1766300000000,
        message: { mid: 'm_1', ...message },
      },
      new Date(),
    );

  it('stores an image and a file and queues one rehost job', async () => {
    await ingest({
      text: 'see attached',
      attachments: [
        { type: 'image', payload: { url: 'https://scontent.test/p.jpg' } },
        { type: 'file', payload: { url: 'https://cdn.fbsbx.test/a.pdf' } },
      ],
    });

    const input = inbox.upsertDm.mock.calls[0][0];
    expect(input.text).toBe('see attached');
    expect(input.attachments).toEqual([
      {
        kind: 'image',
        url: 'https://scontent.test/p.jpg',
        name: null,
        size: null,
      },
      {
        kind: 'file',
        url: 'https://cdn.fbsbx.test/a.pdf',
        name: null,
        size: null,
      },
    ]);
    expect(mediaQueue.add).toHaveBeenCalledTimes(1);
    expect(mediaQueue.add.mock.calls[0][1]).toEqual({ itemId: 'item-1' });
  });

  it('keeps an attachment-only message with empty text', async () => {
    await ingest({
      attachments: [
        { type: 'video', payload: { url: 'https://scontent.test/v.mp4' } },
      ],
    });

    const input = inbox.upsertDm.mock.calls[0][0];
    expect(input.text).toBe('');
    expect(input.attachments).toHaveLength(1);
  });

  it('ignores a sticker and queues nothing', async () => {
    await ingest({
      attachments: [
        {
          type: 'image',
          payload: { url: 'https://scontent.test/like.png', sticker_id: 1 },
        },
      ],
    });

    expect(inbox.upsertDm.mock.calls[0][0].attachments).toBeUndefined();
    expect(mediaQueue.add).not.toHaveBeenCalled();
  });
});
