/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/unbound-method -- test doubles are loosely typed */

import { InboxPollProcessor } from './inbox-poll.processor';
import { MetaDmMediaService } from '../services/meta-dm-media.service';
import { db } from '../../drizzle/db';

jest.mock('../../drizzle/db', () => ({
  db: { query: { inboxItems: { findFirst: jest.fn() } } },
}));

const findFirst = db.query.inboxItems.findFirst as unknown as jest.Mock;

/** A polled Messenger / Instagram DM queues its files for rehosting. */
describe('InboxPollProcessor — Meta DM media', () => {
  let inbox: { upsertDm: jest.Mock };
  let mediaQueue: { add: jest.Mock };
  let processor: InboxPollProcessor;

  beforeEach(() => {
    findFirst.mockReset().mockResolvedValue(undefined);
    inbox = { upsertDm: jest.fn().mockResolvedValue({ id: 'item-1' }) };
    mediaQueue = { add: jest.fn().mockResolvedValue(undefined) };
    const r2 = {
      isOwnPublicUrl: (url: string) => url.startsWith('https://media.test/'),
    };
    processor = new InboxPollProcessor(
      {} as any,
      {} as any,
      inbox as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      new MetaDmMediaService(mediaQueue as any, r2 as any),
      // AvatarRehostService: these DMs carry no author picture.
      { rehost: jest.fn() } as any,
    );
  });

  const dm = (platform: string) => ({
    workspaceId: 'ws-1',
    channelId: 7,
    platform,
    conversationId: 'ig:igsid',
    platformItemId: 'm_1',
    text: '',
    platformCreatedAt: new Date(),
    attachments: [
      {
        kind: 'file',
        url: 'https://cdn.fbsbx.test/a.pdf',
        name: 'a.pdf',
      },
    ],
  });

  it('enqueues the rehost job after upserting an Instagram DM', async () => {
    const out = await (processor as any).upsertPolledDm(dm('instagram'));

    expect(out).toEqual({ id: 'item-1' });
    expect(inbox.upsertDm.mock.calls[0][0].attachments[0].name).toBe('a.pdf');
    expect(mediaQueue.add.mock.calls[0][1]).toEqual({ itemId: 'item-1' });
  });

  it('leaves other platforms on the plain upsert', async () => {
    await (processor as any).upsertPolledDm(dm('mastodon'));

    expect(findFirst).not.toHaveBeenCalled();
    expect(mediaQueue.add).not.toHaveBeenCalled();
    expect(inbox.upsertDm.mock.calls[0][0].attachments).toHaveLength(1);
  });
});
