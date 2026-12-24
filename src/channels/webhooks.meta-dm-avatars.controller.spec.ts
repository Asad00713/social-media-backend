/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- test doubles are loosely typed */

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

/**
 * A Messenger / Instagram customer's picture is stored as our R2 copy, never
 * as Meta's `profile_pic` URL, which expires within days.
 */
describe('WebhooksController — Meta DM author avatars', () => {
  let controller: WebhooksController;
  let inbox: Record<string, jest.Mock>;
  let rehost: { rehost: jest.Mock };

  beforeEach(async () => {
    inbox = {
      findChannelsByPlatformAccount: jest.fn().mockResolvedValue([
        { id: 7, workspaceId: 'ws-1', platformAccountId: 'page' },
        { id: 8, workspaceId: 'ws-2', platformAccountId: 'page' },
      ]),
      upsertDm: jest.fn().mockResolvedValue({ id: 'item-1' }),
    };
    rehost = {
      rehost: jest
        .fn()
        .mockResolvedValue(
          'https://media.test/inbox/avatars/facebook/psid.jpg?v=1',
        ),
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
            getMessengerUserProfile: jest.fn().mockResolvedValue({
              name: 'Ana Khan',
              firstName: 'Ana',
              profilePictureUrl: 'https://scontent.xx.fbcdn.net/p.jpg?oe=1',
            }),
          },
        },
        {
          provide: InstagramService,
          useValue: {
            getInstagramUserProfile: jest.fn().mockResolvedValue({
              name: null,
              username: 'bo',
              profilePictureUrl: 'https://scontent.cdninstagram.com/p.jpg',
            }),
          },
        },
        {
          provide: ChannelService,
          useValue: { getAccessToken: jest.fn().mockResolvedValue('tok') },
        },
        { provide: TemplateWebhooksService, useValue: {} },
        { provide: WhatsAppDeliveryStatusService, useValue: {} },
        { provide: InboxReactionsService, useValue: {} },
        {
          provide: MetaDmMediaService,
          useValue: {
            upsertKeepingMedia: (
              _ref: unknown,
              a: unknown,
              up: (a: unknown) => unknown,
            ) => up(a),
          },
        },
        { provide: AvatarRehostService, useValue: rehost },
        ...queueNames.map((q) => ({
          provide: getQueueToken(q),
          useValue: { add: jest.fn() },
        })),
      ],
    }).compile();
    controller = moduleRef.get(WebhooksController);
  });

  const ingest = (source: 'facebook' | 'instagram', sender = 'psid') =>
    (controller as any).ingestMetaMessagingEvent(
      source,
      'page',
      {
        sender: { id: sender },
        recipient: { id: sender === 'page' ? 'psid' : 'page' },
        timestamp: 1766300000000,
        message: { mid: 'm_1', text: 'hi', is_echo: sender === 'page' },
      },
      new Date(),
    );

  it('a Messenger author is stored with the R2 copy, rehosted once for every workspace', async () => {
    await ingest('facebook');

    expect(rehost.rehost).toHaveBeenCalledTimes(1);
    expect(rehost.rehost).toHaveBeenCalledWith({
      platform: 'facebook',
      platformUserId: 'psid',
      sourceUrl: 'https://scontent.xx.fbcdn.net/p.jpg?oe=1',
    });
    expect(inbox.upsertDm).toHaveBeenCalledTimes(2);
    for (const [input] of inbox.upsertDm.mock.calls) {
      expect(input.authorAvatarUrl).toBe(
        'https://media.test/inbox/avatars/facebook/psid.jpg?v=1',
      );
      expect(input.authorDisplayName).toBe('Ana Khan');
    }
  });

  it('an Instagram author is stored with the R2 copy', async () => {
    await ingest('instagram');

    expect(rehost.rehost).toHaveBeenCalledWith({
      platform: 'instagram',
      platformUserId: 'psid',
      sourceUrl: 'https://scontent.cdninstagram.com/p.jpg',
    });
    expect(inbox.upsertDm.mock.calls[0][0].authorAvatarUrl).toBe(
      'https://media.test/inbox/avatars/facebook/psid.jpg?v=1',
    );
  });

  it('a failed rehost stores null, never Meta URL (the stored avatar is kept)', async () => {
    rehost.rehost.mockResolvedValue(null);

    await ingest('facebook');

    expect(inbox.upsertDm.mock.calls[0][0].authorAvatarUrl).toBeNull();
    expect(inbox.upsertDm.mock.calls[0][0].authorDisplayName).toBe('Ana Khan');
  });
});
