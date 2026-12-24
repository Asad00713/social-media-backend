import type { ChannelDayContentJson } from '../../drizzle/schema/campaigns.schema';
import { slotPost } from './slot-post';

function slot(
  over: Partial<ChannelDayContentJson> = {},
): ChannelDayContentJson {
  return {
    mode: 'manual',
    postType: 'image',
    caption: 'Iced latte is here',
    media: [],
    threadParts: [],
    templateIds: [],
    ...over,
  };
}

const settings = (post: ReturnType<typeof slotPost>, platform: string) =>
  post.platformContent[platform].platformSpecific;

describe('slotPost', () => {
  it("carries the channel's format and settings to where the publisher reads them", () => {
    const post = slotPost(
      slot({
        platformSpecific: {
          instagram: { postType: 'reel', firstComment: '#coffee' },
        },
      }),
      'instagram',
    );
    expect(settings(post, 'instagram')).toEqual({
      postType: 'reel',
      firstComment: '#coffee',
    });
    expect(post.content).toBe('Iced latte is here');
    expect(post.platformContent.instagram.text).toBe('Iced latte is here');
  });

  it('keeps what the composer stored on a file, and only that', () => {
    const [item] = slotPost(
      slot({
        media: [
          {
            id: 'm1',
            filename: 'latte.mp4',
            kind: 'video',
            type: 'video',
            url: 'https://cdn/latte.mp4',
            altText: 'A latte',
            tags: [{ username: 'bean', x: 0.5, y: 0.5 }],
            width: 1080,
            height: 1920,
            durationSec: 12,
            libraryItemId: 'lib-1',
            editedFrom: { sourceId: 'm0' },
          },
        ],
      }),
      'instagram',
    ).mediaItems;
    expect(item).toEqual({
      url: 'https://cdn/latte.mp4',
      type: 'video',
      altText: 'A latte',
      tags: [{ username: 'bean', x: 0.5, y: 0.5 }],
      width: 1080,
      height: 1920,
      durationSec: 12,
      duration: 12,
      libraryItemId: 'lib-1',
    });
  });

  it("uses the platform's own copy of a file", () => {
    const media: ChannelDayContentJson['media'] = [
      {
        id: 'm1',
        filename: 'a.png',
        kind: 'image',
        url: 'https://cdn/marked.png',
        channelVariants: { tiktok: { url: 'https://cdn/clean.png' } },
      },
    ];
    expect(slotPost(slot({ media }), 'tiktok').mediaItems[0].url).toBe(
      'https://cdn/clean.png',
    );
    expect(slotPost(slot({ media }), 'instagram').mediaItems[0].url).toBe(
      'https://cdn/marked.png',
    );
  });

  it('publishes one wording of a caption with variations', () => {
    const c = slot({ caption: '{Hot|Iced} latte', variationPick: 1 });
    expect(slotPost(c, 'facebook').content).toBe('Iced latte');
    expect(
      slotPost({ ...c, variationPick: undefined }, 'facebook').content,
    ).toBe('Hot latte');
  });

  it('gives every post of a thread the wording that was picked', () => {
    const post = slotPost(
      slot({
        caption: '{Hot|Iced} latte',
        variationPick: 1,
        platformSpecific: {
          twitter: {
            postType: 'thread',
            thread: [{ text: '{Hot|Iced} latte' }, { text: '{One|Two}' }],
          },
        },
      }),
      'twitter',
    );
    expect(settings(post, 'twitter').thread).toEqual([
      { text: 'Iced latte' },
      { text: 'Two' },
    ]);
  });

  describe('a slot from before the composer kept a format', () => {
    it.each([
      ['instagram', 'reel', 'reel'],
      ['instagram', 'story', 'story'],
      ['facebook', 'reel', 'reel'],
      ['youtube', 'short', 'short'],
      ['tiktok', 'image', 'photo'],
      ['pinterest', 'video', 'video'],
    ])('%s %s publishes as %s', (platform, postType, expected) => {
      expect(
        settings(slotPost(slot({ postType }), platform), platform).postType,
      ).toBe(expected);
    });

    it('leaves a plain post to the publisher', () => {
      expect(settings(slotPost(slot(), 'instagram'), 'instagram')).toEqual({});
    });

    it('chains the parts of a thread after the caption', () => {
      const post = slotPost(
        slot({ postType: 'thread', caption: 'One', threadParts: ['Two', ' '] }),
        'twitter',
      );
      expect(settings(post, 'twitter')).toEqual({
        postType: 'thread',
        thread: [{ text: 'One', mediaItems: [] }, { text: 'Two' }],
      });
    });

    it('sends a poll in the shape each network takes', () => {
      const c = slot({
        postType: 'poll',
        caption: '',
        poll: {
          question: 'Hot or iced?',
          options: ['Hot', 'Iced'],
          durationDays: 2,
        },
      });
      const x = slotPost(c, 'twitter');
      expect(x.content).toBe('Hot or iced?');
      expect(settings(x, 'twitter').poll).toEqual({
        options: ['Hot', 'Iced'],
        durationMinutes: 2880,
      });
      expect(settings(slotPost(c, 'mastodon'), 'mastodon').poll).toEqual({
        options: ['Hot', 'Iced'],
        expiresInSeconds: 172800,
      });
      const li = slotPost(c, 'linkedin');
      expect(li.content).toBe('');
      expect(settings(li, 'linkedin')).toEqual({
        postType: 'poll',
        pollQuestion: 'Hot or iced?',
        pollOptions: ['Hot', 'Iced'],
        pollDurationDays: 2,
      });
    });
  });
});
