// Ported from socialmedia-frontend
// src/features/composer-v2/lib/format-payload.test.ts and
// format-payload.values-sent.test.ts at 919a8f5e; keep in sync. The cases that
// exercise the composer's close guard (`draftSaveBody`, `draftScheduleBody`,
// `hasUnsavedChanges`) are browser-side and not ported; what they asserted
// about the body is asserted on `withActiveFormatOnly` directly.

import type { SupportedPlatform } from '../../../drizzle/schema/channels.schema';
import type { DraftMediaItem, PlatformOverrides } from '../types/draft.types';
import {
  composedThread,
  nonBlankOptions,
  paddedThread,
  threadPadId,
  withActiveFormatOnly,
  type ThreadTweet,
} from './format-payload';
import { withResolvedVariations } from './variation-picks';

/**
 * The invariant: data for a format that is not the channel's active one is
 * never sent. Switching format only changes `postType` (so switching back
 * restores the work), and every send body goes through `withActiveFormatOnly`.
 */

const photo = (id: string): DraftMediaItem => ({
  id,
  type: 'image',
  url: `https://cdn.test/${id}.jpg`,
  sizeBytes: 10,
});

interface DraftLike {
  base: {
    text: string;
    mediaItems: DraftMediaItem[];
    hashtags: string[];
    mentions: [];
  };
  perPlatform: PlatformOverrides;
  channels: Array<{ channelId: string; platform: SupportedPlatform }>;
}

function draftWith(
  platform: SupportedPlatform,
  platformSpecific: Record<string, unknown>,
  over: Partial<DraftLike> = {},
  overrides: { text?: string; mediaItems?: DraftMediaItem[] } = {},
): DraftLike {
  return {
    base: {
      text: 'Shared caption',
      mediaItems: [],
      hashtags: [],
      mentions: [],
    },
    perPlatform: {
      [platform]: { inheritsFromBase: true, overrides, platformSpecific },
    } as PlatformOverrides,
    channels: [{ channelId: `c-${platform}`, platform }],
    ...over,
  };
}

const psOf = (
  body: { perPlatform?: PlatformOverrides },
  p: SupportedPlatform,
): Record<string, unknown> =>
  (
    body.perPlatform as Record<
      string,
      { platformSpecific: Record<string, unknown> } | undefined
    >
  )[p]!.platformSpecific;

describe('a format switched away from is never sent', () => {
  it('a Threads draft switched from Poll to Post never sends `poll`', () => {
    const draft = draftWith('threads', {
      postType: 'post',
      poll: { options: ['Yes', 'No'] },
    });
    expect(psOf(withActiveFormatOnly(draft), 'threads')).not.toHaveProperty(
      'poll',
    );
  });

  it.each(['twitter', 'threads', 'bluesky', 'mastodon'] as const)(
    '%s switched from Thread to Post never sends `thread`',
    (platform) => {
      const draft = draftWith(platform, {
        postType: 'post',
        thread: [
          { id: 'a', text: 'one' },
          { id: 'b', text: 'two' },
        ],
      });
      expect(psOf(withActiveFormatOnly(draft), platform)).not.toHaveProperty(
        'thread',
      );
    },
  );

  it.each(['twitter', 'mastodon'] as const)(
    '%s switched from Poll to Thread drops the poll',
    (platform) => {
      const draft = draftWith(platform, {
        postType: 'thread',
        poll: { options: ['a', 'b'] },
      });
      const ps = psOf(withActiveFormatOnly(draft), platform);
      expect(ps).not.toHaveProperty('poll');
      expect(Array.isArray(ps.thread)).toBe(true);
    },
  );

  it('a draft with no format chosen is a Post: an old stored thread is not sent', () => {
    const draft = draftWith('twitter', {
      thread: [
        { id: 'a', text: 'one' },
        { id: 'b', text: 'two' },
      ],
    });
    expect(psOf(withActiveFormatOnly(draft), 'twitter')).not.toHaveProperty(
      'thread',
    );
  });

  it('LinkedIn off Poll sends none of the poll keys', () => {
    const draft = draftWith('linkedin', {
      postType: 'post',
      pollQuestion: 'Q?',
      pollOptions: ['a', 'b'],
      pollDurationDays: 7,
    });
    const ps = psOf(withActiveFormatOnly(draft), 'linkedin');
    expect(ps).not.toHaveProperty('pollQuestion');
    expect(ps).not.toHaveProperty('pollOptions');
    expect(ps).not.toHaveProperty('pollDurationDays');
  });

  it('an old LinkedIn Article is the Post it publishes as: poll keys dropped', () => {
    const draft = draftWith('linkedin', {
      postType: 'article',
      pollQuestion: 'Q?',
    });
    expect(psOf(withActiveFormatOnly(draft), 'linkedin')).not.toHaveProperty(
      'pollQuestion',
    );
  });

  it("X's paid partnership is not sent on a Thread or Poll, where it is hidden", () => {
    for (const postType of ['thread', 'poll']) {
      const draft = draftWith('twitter', { postType, paidPartnership: true });
      expect(psOf(withActiveFormatOnly(draft), 'twitter')).not.toHaveProperty(
        'paidPartnership',
      );
    }
    const post = draftWith('twitter', {
      postType: 'post',
      paidPartnership: true,
    });
    expect(psOf(withActiveFormatOnly(post), 'twitter').paidPartnership).toBe(
      true,
    );
  });

  it("a Facebook Story does not send the Post's first comment", () => {
    const draft = draftWith('facebook', {
      postType: 'story',
      firstComment: 'hi',
    });
    expect(psOf(withActiveFormatOnly(draft), 'facebook')).not.toHaveProperty(
      'firstComment',
    );
    // A Post (the default) keeps it.
    const post = draftWith('facebook', { firstComment: 'hi' });
    expect(psOf(withActiveFormatOnly(post), 'facebook').firstComment).toBe(
      'hi',
    );
  });

  it('keeps the abandoned data in the draft it was given, so switching back restores it', () => {
    const draft = draftWith('threads', {
      postType: 'post',
      poll: { options: ['Yes', 'No'] },
    });
    withActiveFormatOnly(draft);
    expect(psOf(draft, 'threads').poll).toEqual({ options: ['Yes', 'No'] });
  });

  it('returns the same body when there is nothing to strip', () => {
    const draft = draftWith('instagram', { postType: 'feed' });
    expect(withActiveFormatOnly(draft)).toBe(draft);
  });

  it('returns the same body without perPlatform', () => {
    const b = { base: { text: 'x', mediaItems: [] } };
    expect(withActiveFormatOnly(b)).toBe(b);
  });
});

describe('a poll is sent without its blank options', () => {
  it('X drops blank options and trims the rest', () => {
    const draft = draftWith('twitter', {
      postType: 'poll',
      poll: { options: ['  Yes ', '', 'No', '   '], durationMinutes: 60 },
    });
    expect(psOf(withActiveFormatOnly(draft), 'twitter').poll).toEqual({
      options: ['Yes', 'No'],
      durationMinutes: 60,
    });
  });

  it('LinkedIn drops blank options', () => {
    const draft = draftWith('linkedin', {
      postType: 'poll',
      pollQuestion: 'Q?',
      pollOptions: ['a', '', 'b'],
    });
    expect(psOf(withActiveFormatOnly(draft), 'linkedin').pollOptions).toEqual([
      'a',
      'b',
    ]);
  });

  it('a poll with nothing blank is the same body', () => {
    const draft = draftWith('threads', {
      postType: 'poll',
      poll: { options: ['Yes', 'No'] },
    });
    expect(withActiveFormatOnly(draft)).toBe(draft);
  });

  it('nonBlankOptions drops non-strings too', () => {
    expect(nonBlankOptions(['a', 3, null, ' b '])).toEqual(['a', 'b']);
    expect(nonBlankOptions(undefined)).toEqual([]);
  });
});

describe('a thread is sent as composed', () => {
  it('post 1 is the caption and the media, never the stale stored copy', () => {
    const draft = draftWith(
      'twitter',
      {
        postType: 'thread',
        thread: [
          { id: 'a', text: 'stale first' },
          { id: 'b', text: 'second', mediaItems: [photo('p2')] },
        ],
      },
      {
        base: {
          text: 'Fresh caption',
          mediaItems: [photo('p1')],
          hashtags: [],
          mentions: [],
        },
      },
    );
    const thread = psOf(withActiveFormatOnly(draft), 'twitter')
      .thread as ThreadTweet[];
    expect(thread.map((t) => t.text)).toEqual(['Fresh caption', 'second']);
    // Every post carries its own media, in the field the publishers read.
    expect(thread[0].mediaItems?.map((m) => m.id)).toEqual(['p1']);
    expect(thread[1].mediaItems?.map((m) => m.id)).toEqual(['p2']);
  });

  it("post 1 is the channel's own caption and media when it has them", () => {
    const draft = draftWith(
      'threads',
      { postType: 'thread', thread: [] },
      {},
      { text: 'Threads only', mediaItems: [photo('own')] },
    );
    const thread = psOf(withActiveFormatOnly(draft), 'threads')
      .thread as ThreadTweet[];
    expect(thread[0].text).toBe('Threads only');
    expect(thread[0].mediaItems?.map((m) => m.id)).toEqual(['own']);
  });

  it('a thread chosen but never typed into is sent as the two posts on screen', () => {
    const draft = draftWith('bluesky', { postType: 'thread' });
    const thread = psOf(withActiveFormatOnly(draft), 'bluesky')
      .thread as ThreadTweet[];
    expect(thread).toHaveLength(2);
    expect(thread[1]).toEqual({ id: threadPadId(1), text: '' });
  });

  it("post 1 publishes the channel's own copy of a file", () => {
    const item: DraftMediaItem = {
      ...photo('wm'),
      channelVariants: {
        twitter: {
          id: 'wm-x',
          url: 'https://cdn.test/plain.jpg',
          sizeBytes: 9,
        },
      },
    };
    const draft = draftWith(
      'twitter',
      { postType: 'thread' },
      {
        base: { text: 'cap', mediaItems: [item], hashtags: [], mentions: [] },
      },
    );
    const thread = psOf(withActiveFormatOnly(draft), 'twitter')
      .thread as ThreadTweet[];
    expect(thread[0].mediaItems?.[0].url).toBe('https://cdn.test/plain.jpg');
  });

  it("post 1's `{a|b}` wording is resolved on send like the caption", () => {
    const draft = draftWith(
      'twitter',
      {
        postType: 'thread',
        thread: [
          { id: 'a', text: 'old' },
          { id: 'b', text: 'two' },
        ],
      },
      {
        base: {
          text: '{Hi|Hello} there',
          mediaItems: [],
          hashtags: [],
          mentions: [],
        },
      },
    );
    const sent = withResolvedVariations(withActiveFormatOnly(draft));
    const thread = psOf(sent, 'twitter').thread as ThreadTweet[];
    expect(thread[0].text).toBe('Hi there');
  });
});

describe('paddedThread / composedThread', () => {
  it('pads with ids the route and the editor agree on', () => {
    expect(paddedThread(undefined).map((t) => t.id)).toEqual([
      threadPadId(0),
      threadPadId(1),
    ]);
    expect(paddedThread([{ id: 'x', text: '' }], 4).map((t) => t.id)).toEqual([
      'x',
      threadPadId(1),
      threadPadId(2),
      threadPadId(3),
    ]);
  });

  it('composes post 1 from the head and leaves replies alone', () => {
    const replies = [
      { id: 'a', text: 'old' },
      { id: 'b', text: 'two', mediaItems: [photo('m')] },
    ];
    const out = composedThread(replies, { text: 'new', mediaItems: [] });
    expect(out[0]).toEqual({ id: 'a', text: 'new', mediaItems: [] });
    expect(out[1]).toBe(replies[1]);
  });
});

// format-payload.values-sent.test.ts
describe('values sent — the ones the composer SHOWS', () => {
  const body = (perPlatform: Record<string, unknown>) =>
    withActiveFormatOnly({
      base: { text: 'Shared caption', mediaItems: [] },
      perPlatform: perPlatform as PlatformOverrides,
    });

  const entry = (platformSpecific: Record<string, unknown>) => ({
    inheritsFromBase: true,
    overrides: {},
    platformSpecific,
  });

  describe('YouTube visibility (Y2)', () => {
    it('sends the Public the Visibility row shows when it was never touched', () => {
      const sent = body({ youtube: entry({ title: 'T', madeForKids: false }) });
      expect(psOf(sent, 'youtube')).toMatchObject({ privacyStatus: 'public' });
    });

    it('sends a chosen visibility as is', () => {
      for (const privacyStatus of ['unlisted', 'private']) {
        const sent = body({ youtube: entry({ title: 'T', privacyStatus }) });
        expect(psOf(sent, 'youtube')).toMatchObject({ privacyStatus });
      }
    });

    it('does not put a YouTube setting on an empty entry', () => {
      const sent = body({ youtube: entry({}) });
      expect(psOf(sent, 'youtube')).toEqual({});
    });
  });

  describe('TikTok privacy (K2)', () => {
    it('sends a chosen level as TikTok’s own value', () => {
      const sent = body({ tiktok: entry({ privacy: 'FOLLOWER_OF_CREATOR' }) });
      expect(psOf(sent, 'tiktok')).toMatchObject({
        privacy: 'FOLLOWER_OF_CREATOR',
      });
    });

    it('rewrites an older draft’s slug to the enum', () => {
      expect(
        psOf(body({ tiktok: entry({ privacy: 'public' }) }), 'tiktok'),
      ).toMatchObject({ privacy: 'PUBLIC_TO_EVERYONE' });
      expect(
        psOf(body({ tiktok: entry({ privacy: 'private' }) }), 'tiktok'),
      ).toMatchObject({ privacy: 'SELF_ONLY' });
    });

    it('never sends an old `friends`, which named two audiences', () => {
      const ps = psOf(
        body({ tiktok: entry({ privacy: 'friends', title: 'x' }) }),
        'tiktok',
      );
      expect('privacy' in ps).toBe(false);
      expect(ps.title).toBe('x');
    });

    it('never sends an unknown value either', () => {
      const ps = psOf(
        body({ tiktok: entry({ privacy: 'toString' }) }),
        'tiktok',
      );
      expect('privacy' in ps).toBe(false);
    });
  });
});
