import type { ChannelDayContentJson } from '../../drizzle/schema/campaigns.schema';
import type { MediaItem } from '../../drizzle/schema/posts.schema';
import {
  hasVariations,
  resolveVariationAt,
} from '../../posts/lib/rotating-variations';

/** The entry the publisher reads for a channel, in the composer's own shape. */
export interface SlotPlatformContent {
  text: string;
  inheritsFromBase: true;
  platformSpecific: Record<string, unknown>;
}

export interface SlotPost {
  content: string;
  mediaItems: MediaItem[];
  platformContent: Record<string, SlotPlatformContent>;
}

type SlotMedia = ChannelDayContentJson['media'][number];

const CHAIN_FORMATS: Record<string, string> = {
  thread: 'thread',
  poll: 'poll',
};

/**
 * The composer's format for a slot written before slots kept one: the slot's
 * own `postType` words, per platform. A word a platform has no format for is
 * left out, and its publisher's default stands.
 */
const FORMAT_OF: Record<string, Record<string, string>> = {
  instagram: { reel: 'reel', story: 'story' },
  facebook: { reel: 'reel', story: 'story' },
  youtube: { short: 'short', video: 'video' },
  tiktok: { image: 'photo', carousel: 'photo', video: 'video' },
  pinterest: { image: 'image', carousel: 'image', video: 'video' },
  linkedin: { poll: 'poll' },
  twitter: CHAIN_FORMATS,
  threads: CHAIN_FORMATS,
  mastodon: CHAIN_FORMATS,
  bluesky: { thread: 'thread' },
};

/** What a file keeps for the editor alone. */
const EDITOR_KEYS = new Set(['id', 'filename', 'editedFrom']);

const MINUTES_PER_DAY = 24 * 60;
const SECONDS_PER_DAY = MINUTES_PER_DAY * 60;

/** One file as the publishers take it, in this platform's own copy if it has one. */
function toMediaItem(item: SlotMedia, platform: string): MediaItem {
  const { kind, type, channelVariants, ...rest } = item;
  const own = channelVariants?.[platform];
  const kept = Object.fromEntries(
    Object.entries(rest).filter(([key]) => !EDITOR_KEYS.has(key)),
  );
  return {
    ...kept,
    ...(own
      ? { url: own.url, width: own.width, height: own.height }
      : { url: item.url ?? '' }),
    ...(item.durationSec !== undefined ? { duration: item.durationSec } : {}),
    type: (type ?? kind) as MediaItem['type'],
  };
}

function legacyPoll(
  platform: string,
  poll: NonNullable<ChannelDayContentJson['poll']>,
): Record<string, unknown> {
  const { options, question, durationDays } = poll;
  switch (platform) {
    case 'linkedin':
      return {
        pollQuestion: question,
        pollOptions: options,
        pollDurationDays: durationDays,
      };
    case 'mastodon':
      return {
        poll: { options, expiresInSeconds: durationDays * SECONDS_PER_DAY },
      };
    case 'threads':
      return { poll: { options } };
    default:
      return {
        poll: { options, durationMinutes: durationDays * MINUTES_PER_DAY },
      };
  }
}

/**
 * A campaign slot as the post that goes out.
 *
 * The publishers read a post's format and settings from
 * `platformContent[platform].platformSpecific`. Campaigns stored them on the
 * slot and then wrote only the caption and the file urls, so a Reel went out
 * as a feed post, and first comments, alt text, threads and polls were lost.
 */
export function slotPost(
  slot: ChannelDayContentJson,
  platform: string,
): SlotPost {
  const mediaItems = (slot.media ?? []).map((m) => toMediaItem(m, platform));
  const stored = slot.platformSpecific?.[platform] as
    | Record<string, unknown>
    | undefined;
  const platformSpecific: Record<string, unknown> = { ...stored };

  let content = slot.caption ?? '';
  if (hasVariations(content)) {
    content = resolveVariationAt(content, slot.variationPick ?? 0);
  }

  if (platformSpecific.postType === undefined) {
    const format = FORMAT_OF[platform]?.[slot.postType];
    if (format) platformSpecific.postType = format;
    if (format === 'thread' && platformSpecific.thread === undefined) {
      platformSpecific.thread = [
        { text: content, mediaItems },
        ...(slot.threadParts ?? [])
          .filter((text) => text.trim() !== '')
          .map((text) => ({ text })),
      ];
    }
    if (format === 'poll' && slot.poll) {
      Object.assign(platformSpecific, legacyPoll(platform, slot.poll));
      // Everywhere but LinkedIn the post's own text is the question.
      if (platform !== 'linkedin' && content.trim() === '') {
        content = slot.poll.question;
      }
    }
  } else if (Array.isArray(platformSpecific.thread)) {
    // Post 1 is the caption; every reply takes the same wording as it.
    const pick = slot.variationPick ?? 0;
    platformSpecific.thread = platformSpecific.thread.map(
      (part: { text?: string }, i) => ({
        ...part,
        text: i === 0 ? content : resolveVariationAt(part.text ?? '', pick),
      }),
    );
  }

  return {
    content,
    mediaItems,
    platformContent: {
      [platform]: { text: content, inheritsFromBase: true, platformSpecific },
    },
  };
}
