// Parity cases for the composer's send step (socialmedia-frontend
// `composerApi.publish` / `composerApi.schedule` at 919a8f5e): what a
// server-side author sends must be what the web composer sends.

import type { SupportedPlatform } from '../../../drizzle/schema/channels.schema';
import type { RecurrenceRule } from '../../lib/recurrence';
import { resolveVariationAt } from '../../lib/rotating-variations';
import type { DraftMediaItem, PlatformOverrides } from '../types/draft.types';
import { withoutResolvedChannelMedia } from './channel-media';
import { prepareComposerSend } from './prepare-composer-send';
import { withVariationPick } from './variation-picks';

const CAPTION = 'Latte is {back|here again|on the bar}. {Try it|Grab one}.';

const RULE: RecurrenceRule = {
  freq: 'weekly',
  interval: 1,
  ends: { type: 'never' },
};
const ROTATING: RecurrenceRule = { ...RULE, rotateVariations: true };

const CLEAN = { id: 'clean', url: 'https://cdn/clean.jpg', sizeBytes: 10 };

const marked: DraftMediaItem = {
  id: 'marked',
  type: 'image',
  url: 'https://cdn/marked.jpg',
  sizeBytes: 12,
  altText: 'A cake',
  channelVariants: { tiktok: CLEAN },
};

const plain: DraftMediaItem = {
  id: 'plain',
  type: 'image',
  url: 'https://cdn/plain.jpg',
  sizeBytes: 5,
};

function pp(map: Record<string, unknown>): PlatformOverrides {
  return map as PlatformOverrides;
}

interface LooseEntry {
  inheritsFromBase: boolean;
  overrides: { text?: string; mediaItems?: DraftMediaItem[] };
  platformSpecific: Record<string, unknown>;
  unresolvedMedia?: { items?: DraftMediaItem[]; isNewEntry?: boolean };
}

function entry(
  sent: { perPlatform?: PlatformOverrides },
  platform: SupportedPlatform,
): LooseEntry | undefined {
  return (sent.perPlatform as Record<string, LooseEntry | undefined>)[platform];
}

/** What a channel publishes, read the way PayloadResolverService reads it. */
function published(
  sent: {
    base: { text: string; mediaItems: DraftMediaItem[] };
    perPlatform?: PlatformOverrides;
  },
  platform: SupportedPlatform,
) {
  const ov = entry(sent, platform)?.overrides;
  return {
    text: ov?.text ?? sent.base.text,
    mediaIds: (ov?.mediaItems ?? sent.base.mediaItems).map((m) => m.id),
  };
}

function publishBody(
  platforms: SupportedPlatform[],
  opts: {
    text?: string;
    mediaItems?: DraftMediaItem[];
    perPlatform?: PlatformOverrides;
  } = {},
) {
  return {
    draftId: '00000000-0000-4000-8000-000000000001',
    base: {
      text: opts.text ?? CAPTION,
      mediaItems: opts.mediaItems ?? [],
      hashtags: [],
      mentions: [],
    },
    perPlatform: opts.perPlatform,
    channels: platforms.map((platform, i) => ({
      channelId: `00000000-0000-4000-8000-00000000010${i}`,
      platform,
      publishStatus: 'queued' as const,
      retryCount: 0,
    })),
  };
}

function scheduleBody(
  platforms: SupportedPlatform[],
  recurrence: RecurrenceRule | undefined,
  opts: Parameters<typeof publishBody>[1] = {},
) {
  return {
    ...publishBody(platforms, opts),
    scheduledAt: '2027-01-04T09:00:00.000Z',
    ...(recurrence ? { recurrence } : {}),
  };
}

describe('prepareComposerSend — spintax', () => {
  it('no channel on the post publishes a brace, and each gets its own wording', () => {
    const platforms: SupportedPlatform[] = ['instagram', 'facebook', 'twitter'];
    const sent = prepareComposerSend(publishBody(platforms));
    const texts = platforms.map((p) => published(sent, p).text);
    for (const t of texts) expect(t).not.toMatch(/[{}|]/);
    // 6 wordings, 3 channels: all three differ.
    expect(new Set(texts).size).toBe(3);
    platforms.forEach((p, i) =>
      expect(published(sent, p).text).toBe(resolveVariationAt(CAPTION, i)),
    );
  });

  it('a pick wins over the channel’s place', () => {
    const sent = prepareComposerSend(
      publishBody(['instagram', 'facebook'], {
        perPlatform: withVariationPick({}, 'facebook', 4),
      }),
    );
    expect(published(sent, 'facebook').text).toBe(
      resolveVariationAt(CAPTION, 4),
    );
  });
});

describe('prepareComposerSend — inherit vs override', () => {
  it('a following channel stays following; a customised one resolves ITS caption', () => {
    const sent = prepareComposerSend(
      publishBody(['instagram', 'linkedin'], {
        perPlatform: pp({
          linkedin: {
            inheritsFromBase: false,
            overrides: { text: 'Own {x|y|z}' },
            platformSpecific: { visibility: 'public' },
          },
        }),
      }),
    );
    expect(entry(sent, 'instagram')?.inheritsFromBase).toBe(true);
    expect(entry(sent, 'linkedin')?.inheritsFromBase).toBe(false);
    // LinkedIn is the second platform: index 1 of its own caption.
    expect(published(sent, 'linkedin').text).toBe('Own y');
    expect(entry(sent, 'linkedin')?.platformSpecific).toEqual({
      visibility: 'public',
    });
  });

  it('the shared draft itself is not rewritten', () => {
    const b = publishBody(['instagram']);
    const sent = prepareComposerSend(b);
    expect(sent.base).toBe(b.base);
  });
});

describe('prepareComposerSend — media per channel', () => {
  it('only the channel with a copy publishes it; the rest publish the shared list', () => {
    const sent = prepareComposerSend(
      publishBody(['facebook', 'tiktok'], {
        text: 'No groups',
        mediaItems: [plain, marked],
      }),
    );
    expect(published(sent, 'tiktok').mediaIds).toEqual(['plain', 'clean']);
    expect(published(sent, 'facebook').mediaIds).toEqual(['plain', 'marked']);
    expect(entry(sent, 'facebook')).toBeUndefined();
  });

  it('copies and wordings land on the same entry, and the swap can be undone', () => {
    const sent = prepareComposerSend(
      publishBody(['facebook', 'tiktok'], { mediaItems: [marked] }),
    );
    const tiktok = entry(sent, 'tiktok');
    expect(tiktok?.overrides.text).toBe(resolveVariationAt(CAPTION, 1));
    expect(tiktok?.overrides.mediaItems?.map((m) => m.id)).toEqual(['clean']);
    expect(tiktok?.unresolvedMedia).toEqual({ isNewEntry: true });
    // Reopened: the media swap is undone, the resolved wording stays.
    const reopened = withoutResolvedChannelMedia(sent.perPlatform) as Record<
      string,
      LooseEntry
    >;
    expect(reopened.tiktok.overrides).toEqual({
      text: resolveVariationAt(CAPTION, 1),
    });
  });
});

describe('prepareComposerSend — variation sources', () => {
  it('a rotating repeat records each caption WITH its groups, at the index it published', () => {
    const sent = prepareComposerSend(
      scheduleBody(['instagram', 'facebook'], ROTATING),
    );
    expect(sent.variationSources).toEqual({
      instagram: { text: CAPTION, index: 0 },
      facebook: { text: CAPTION, index: 1 },
    });
    // The invariant the series relies on: source at its index IS what went out.
    for (const [platform, source] of Object.entries(sent.variationSources!)) {
      expect(resolveVariationAt(source.text, source.index)).toBe(
        published(sent, platform as SupportedPlatform).text,
      );
    }
  });

  it('a picked channel is resolved but not recorded', () => {
    const sent = prepareComposerSend(
      scheduleBody(['instagram', 'facebook'], ROTATING, {
        perPlatform: withVariationPick({}, 'instagram', 2),
      }),
    );
    expect(Object.keys(sent.variationSources ?? {})).toEqual(['facebook']);
    expect(published(sent, 'instagram').text).toBe(
      resolveVariationAt(CAPTION, 2),
    );
  });

  it('a repeat that does not rotate records nothing', () => {
    const sent = prepareComposerSend(scheduleBody(['instagram'], RULE));
    expect(sent).not.toHaveProperty('variationSources');
  });

  it('a publish body never gets sources, even with a rotating schedule.recurrence', () => {
    const sent = prepareComposerSend({
      ...publishBody(['instagram']),
      schedule: { mode: 'now' as const, recurrence: ROTATING },
    });
    expect(sent).not.toHaveProperty('variationSources');
    expect(published(sent, 'instagram').text).toBe(
      resolveVariationAt(CAPTION, 0),
    );
  });
});

describe('prepareComposerSend — passthrough', () => {
  it('a body with no copies, no groups and no rotating repeat is the same object', () => {
    const b = scheduleBody(['instagram', 'tiktok'], ROTATING, {
      text: 'Plain caption',
      mediaItems: [plain],
    });
    expect(prepareComposerSend(b)).toBe(b);
  });

  it('never changes the body it was given', () => {
    const b = scheduleBody(['facebook', 'tiktok'], ROTATING, {
      mediaItems: [marked],
    });
    const snapshot = JSON.stringify(b);
    prepareComposerSend(b);
    expect(JSON.stringify(b)).toBe(snapshot);
  });
});

describe('prepareComposerSend — active format first', () => {
  it('an abandoned poll is not sent', () => {
    const sent = prepareComposerSend(
      publishBody(['threads'], {
        text: 'Plain',
        perPlatform: pp({
          threads: {
            inheritsFromBase: true,
            overrides: {},
            platformSpecific: {
              postType: 'post',
              poll: { options: ['a', 'b'] },
            },
          },
        }),
      }),
    );
    expect(entry(sent, 'threads')?.platformSpecific).not.toHaveProperty('poll');
  });

  it('thread post 1 is composed from the caption BEFORE it is resolved, so it matches the caption', () => {
    const sent = prepareComposerSend(
      scheduleBody(['instagram', 'twitter'], ROTATING, {
        perPlatform: pp({
          twitter: {
            inheritsFromBase: true,
            overrides: {},
            platformSpecific: {
              postType: 'thread',
              thread: [
                { id: 'a', text: 'stale' },
                { id: 'b', text: 'Two {c|d}' },
              ],
            },
          },
        }),
      }),
    );
    const thread = entry(sent, 'twitter')?.platformSpecific.thread as Array<{
      text: string;
    }>;
    expect(thread[0].text).toBe(published(sent, 'twitter').text);
    expect(thread[0].text).toBe(resolveVariationAt(CAPTION, 1));
    expect(thread[1].text).toBe('Two d');
    // The series keeps the composed thread with its groups.
    expect(sent.variationSources?.twitter).toEqual({
      text: CAPTION,
      thread: [CAPTION, 'Two {c|d}'],
      index: 1,
    });
  });

  it("thread post 1 carries the channel's own copy of a file", () => {
    const item: DraftMediaItem = {
      ...plain,
      channelVariants: { twitter: CLEAN },
    };
    const sent = prepareComposerSend(
      publishBody(['twitter'], {
        text: 'No groups',
        mediaItems: [item],
        perPlatform: pp({
          twitter: {
            inheritsFromBase: true,
            overrides: {},
            platformSpecific: { postType: 'thread' },
          },
        }),
      }),
    );
    const thread = entry(sent, 'twitter')?.platformSpecific.thread as Array<{
      mediaItems?: DraftMediaItem[];
    }>;
    expect(thread[0].mediaItems?.map((m) => m.id)).toEqual(['clean']);
    expect(published(sent, 'twitter').mediaIds).toEqual(['clean']);
  });
});
