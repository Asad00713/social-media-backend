// Ported from socialmedia-frontend src/features/composer-v2/lib/format-payload.ts
// at 919a8f5e; keep in sync.
//
// Hand-rolled: this is our own draft shape and our own publish contract
// (which `platformSpecific` keys each format sends).
//
// What is ported: `withActiveFormatOnly` and the thread/poll helpers it uses
// (`activePostTypeOf`, `threadPadId`, `paddedThread`, `composedThread`,
// `nonBlankOptions`, `THREAD_MIN_POSTS`). No browser-only state is read.
// `YOUTUBE_DEFAULT_PRIVACY` is reused from the YouTube publisher, which holds
// the same `'public'` the composer's Visibility row shows.

import type { SupportedPlatform } from '../../../drizzle/schema/channels.schema';
import { YOUTUBE_DEFAULT_PRIVACY } from '../../publishers/youtube.publisher';
import type {
  BaseContent,
  DraftMediaItem,
  PlatformOverrides,
} from '../types/draft.types';
import { mediaForChannel } from './channel-media';
import {
  defaultPostType,
  getActivePostType,
  resolvePostType,
} from './post-types';
import {
  asPlatformOverrides,
  overridesMap,
  type SendOverride,
  type SendOverrideMap,
} from './send-prep.types';
import { tiktokPrivacyOf } from './tiktok-privacy';

/** The parts of a save/publish/schedule body these read. */
export interface FormatPayloadSource {
  base: Pick<BaseContent, 'text' | 'mediaItems'>;
  perPlatform?: PlatformOverrides;
}

/** One post of a thread, as the composer stores and sends it. */
export interface ThreadTweet {
  id: string;
  text: string;
  mediaItems?: DraftMediaItem[];
}

/** Post 1 of a thread: the channel's own caption and media. */
interface ThreadHead {
  text: string;
  mediaItems: DraftMediaItem[];
}

/** The networks whose publishers walk `metadata.thread`. */
const THREAD_PLATFORMS: ReadonlySet<SupportedPlatform> =
  new Set<SupportedPlatform>(['twitter', 'threads', 'bluesky', 'mastodon']);

/** The networks whose poll lives in `platformSpecific.poll`. */
const POLL_PLATFORMS: ReadonlySet<SupportedPlatform> =
  new Set<SupportedPlatform>(['twitter', 'threads', 'mastodon']);

/** LinkedIn keeps its poll in three flat keys rather than one object. */
const LINKEDIN_POLL_KEYS = [
  'pollQuestion',
  'pollOptions',
  'pollDurationDays',
] as const;

/** A thread of one is not a thread: it is drawn, sent and checked with two. */
export const THREAD_MIN_POSTS = 2;

/** The format a channel is posting as, exactly as the format pills read it. */
export function activePostTypeOf(
  platform: SupportedPlatform,
  platformSpecific: unknown,
): string {
  return resolvePostType(
    platform,
    getActivePostType(
      platform,
      platformSpecific as Record<string, unknown> | undefined,
      defaultPostType(platform),
    ),
  );
}

/** The id of a thread post that exists on screen but not yet in the draft. */
export function threadPadId(index: number): string {
  return `thread-post-${index + 1}`;
}

/** The stored thread, padded to at least `length` posts. */
export function paddedThread(
  stored: readonly ThreadTweet[] | undefined,
  length = THREAD_MIN_POSTS,
): ThreadTweet[] {
  const out = [...(stored ?? [])];
  for (let i = out.length; i < length; i++)
    out.push({ id: threadPadId(i), text: '' });
  return out;
}

/**
 * The thread as it is composed AND as it publishes: post 1 IS the channel's
 * caption and media (never the stored copy), posts 2..n are what was stored.
 */
export function composedThread(
  stored: readonly ThreadTweet[] | undefined,
  head: ThreadHead,
): ThreadTweet[] {
  return paddedThread(stored).map((post, i) =>
    i === 0 ? { ...post, text: head.text, mediaItems: head.mediaItems } : post,
  );
}

/** Poll options as sent: blank ones dropped, the rest trimmed. */
export function nonBlankOptions(
  options: readonly unknown[] | undefined,
): string[] {
  return (options ?? [])
    .filter((o): o is string => typeof o === 'string' && o.trim() !== '')
    .map((o) => o.trim());
}

function sameStrings(a: readonly unknown[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * One channel's `platformSpecific` as it may be sent: only the active
 * format's fields, in the shape the publisher reads. The same object when
 * nothing changes.
 */
function sendablePlatformSpecific(
  platform: SupportedPlatform,
  entry: SendOverride,
  base: FormatPayloadSource['base'],
): SendOverride['platformSpecific'] {
  const ps = entry.platformSpecific;
  const postType = activePostTypeOf(platform, ps);
  const next: Record<string, unknown> = { ...ps };
  let isChanged = false;

  const drop = (key: string) => {
    if (key in next) {
      delete next[key];
      isChanged = true;
    }
  };

  if (THREAD_PLATFORMS.has(platform)) {
    if (postType === 'thread') {
      next.thread = composedThread(ps.thread as ThreadTweet[] | undefined, {
        text: entry.overrides?.text ?? base.text ?? '',
        mediaItems: entry.overrides?.mediaItems ?? base.mediaItems ?? [],
      }).map((post) =>
        // A channel's own copy of a file is what that channel publishes, in
        // a thread as anywhere else.
        post.mediaItems
          ? { ...post, mediaItems: mediaForChannel(post.mediaItems, platform) }
          : post,
      );
      isChanged = true;
    } else {
      drop('thread');
    }
  }

  if (POLL_PLATFORMS.has(platform)) {
    if (postType === 'poll') {
      const poll = ps.poll as { options?: unknown[] } | undefined;
      if (poll && Array.isArray(poll.options)) {
        const options = nonBlankOptions(poll.options);
        if (!sameStrings(poll.options, options)) {
          next.poll = { ...poll, options };
          isChanged = true;
        }
      }
    } else {
      drop('poll');
    }
  }

  if (platform === 'linkedin') {
    if (postType === 'poll') {
      const raw = ps.pollOptions as unknown[] | undefined;
      if (Array.isArray(raw)) {
        const options = nonBlankOptions(raw);
        if (!sameStrings(raw, options)) {
          next.pollOptions = options;
          isChanged = true;
        }
      }
    } else {
      LINKEDIN_POLL_KEYS.forEach(drop);
    }
  }

  // Hidden on X's Thread and Poll, so a `true` left from a single post must
  // not ride along on either.
  if (platform === 'twitter' && postType !== 'post') drop('paidPartnership');

  // A Facebook Story has no comments.
  if (platform === 'facebook' && postType === 'story') drop('firstComment');

  // YouTube's Visibility row shows Public until it is touched; that value is
  // sent. Only on an entry that holds something — an empty one is not a
  // YouTube post yet.
  if (
    platform === 'youtube' &&
    ps.privacyStatus === undefined &&
    Object.values(ps).some((v) => v !== undefined)
  ) {
    next.privacyStatus = YOUTUBE_DEFAULT_PRIVACY;
    isChanged = true;
  }

  // TikTok's privacy goes out as TikTok's own enum; an old `friends` is
  // dropped (unchosen), so the Checks block it rather than guess an audience.
  if (platform === 'tiktok' && 'privacy' in ps) {
    const level = tiktokPrivacyOf(ps.privacy);
    if (level !== ps.privacy) {
      if (level) next.privacy = level;
      else delete next.privacy;
      isChanged = true;
    }
  }

  return isChanged ? next : entry.platformSpecific;
}

/**
 * The body as it may leave the composer: every channel carries only its
 * ACTIVE format's data.
 *
 * Switching format only changes `postType`, so an abandoned thread or poll
 * stays in the draft — but the X, Threads, Bluesky and Mastodon publishers
 * decide from `thread.length > 1` and `poll`, not `postType`, so anything left
 * behind would publish. Also composes each thread (`composedThread`).
 *
 * Every entry of `perPlatform` is read, not only the post's channels.
 * Returns the same object when nothing changes.
 */
export function withActiveFormatOnly<T extends FormatPayloadSource>(
  body: T,
): T {
  const perPlatform = overridesMap(body.perPlatform);
  if (!perPlatform) return body;
  let out: SendOverrideMap | undefined;
  for (const platform of Object.keys(perPlatform) as SupportedPlatform[]) {
    const entry = perPlatform[platform];
    if (!entry?.platformSpecific) continue;
    const platformSpecific = sendablePlatformSpecific(
      platform,
      entry,
      body.base,
    );
    if (platformSpecific === entry.platformSpecific) continue;
    out = {
      ...(out ?? perPlatform),
      [platform]: { ...entry, platformSpecific },
    };
  }
  return out ? { ...body, perPlatform: asPlatformOverrides(out) } : body;
}
