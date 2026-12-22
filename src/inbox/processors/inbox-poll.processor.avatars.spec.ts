/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- test doubles are loosely typed */

import { InboxPollProcessor } from './inbox-poll.processor';

/**
 * A polled Messenger / Instagram DM is stored with our R2 copy of the
 * author's picture, never Meta's expiring `profile_pic` URL.
 */
describe('InboxPollProcessor — Meta DM author avatars', () => {
  let inbox: { upsertDm: jest.Mock };
  let rehost: { rehost: jest.Mock };
  let processor: InboxPollProcessor;

  beforeEach(() => {
    inbox = { upsertDm: jest.fn().mockResolvedValue({ id: 'item-1' }) };
    rehost = {
      rehost: jest
        .fn()
        .mockResolvedValue(
          'https://media.test/inbox/avatars/instagram/igsid.jpg?v=1',
        ),
    };
    const metaDmMedia = {
      upsertKeepingMedia: (
        _ref: unknown,
        a: unknown,
        up: (a: unknown) => unknown,
      ) => up(a),
    };
    processor = new InboxPollProcessor(
      {} as any,
      {} as any,
      inbox as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      metaDmMedia as any,
      rehost as any,
    );
  });

  const dm = (platform: string, over: Record<string, unknown> = {}) => ({
    workspaceId: 'ws-1',
    channelId: 7,
    platform,
    conversationId: 'acct:igsid',
    platformItemId: 'm_1',
    authorPlatformId: 'igsid',
    authorAvatarUrl: 'https://scontent.cdninstagram.com/p.jpg?oe=1',
    text: 'hi',
    platformCreatedAt: new Date(),
    ...over,
  });

  it.each(['instagram', 'facebook'])(
    'a %s DM is stored with the R2 copy of the author picture',
    async (platform) => {
      await (processor as any).upsertPolledDm(dm(platform));

      expect(rehost.rehost).toHaveBeenCalledWith({
        platform,
        platformUserId: 'igsid',
        sourceUrl: 'https://scontent.cdninstagram.com/p.jpg?oe=1',
      });
      expect(inbox.upsertDm.mock.calls[0][0].authorAvatarUrl).toBe(
        'https://media.test/inbox/avatars/instagram/igsid.jpg?v=1',
      );
    },
  );

  it('a failed rehost stores null, never Meta URL', async () => {
    rehost.rehost.mockResolvedValue(null);

    await (processor as any).upsertPolledDm(dm('instagram'));

    expect(inbox.upsertDm.mock.calls[0][0].authorAvatarUrl).toBeNull();
  });

  it('no picture or no author id: nothing to rehost', async () => {
    await (processor as any).upsertPolledDm(
      dm('instagram', { authorAvatarUrl: null }),
    );
    await (processor as any).upsertPolledDm(
      dm('instagram', { authorPlatformId: null }),
    );

    expect(rehost.rehost).not.toHaveBeenCalled();
    expect(inbox.upsertDm.mock.calls[0][0].authorAvatarUrl).toBeNull();
    expect(inbox.upsertDm.mock.calls[1][0].authorAvatarUrl).toBeNull();
  });

  it('other platforms keep their avatar URL as given', async () => {
    await (processor as any).upsertPolledDm(
      dm('bluesky', { authorAvatarUrl: 'https://cdn.bsky.app/a.jpg' }),
    );

    expect(rehost.rehost).not.toHaveBeenCalled();
    expect(inbox.upsertDm.mock.calls[0][0].authorAvatarUrl).toBe(
      'https://cdn.bsky.app/a.jpg',
    );
  });
});
