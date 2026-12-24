// Ported from socialmedia-frontend at 919a8f5e; keep in sync:
// - `getActivePostType`  ← src/features/composer/lib/post-type.ts
// - `resolvePostType`    ← src/features/composer-v2/lib/post-types.ts (ALIASES)
// - `defaultPostType`    ← `getPostTypes(platform)[0] ?? 'post'`, i.e.
//   composer-v2/lib/post-types.ts OVERRIDES, else
//   composer/lib/platform-capabilities.ts `postTypes[0]`.
//
// Only what `withActiveFormatOnly` reads. Labels, icons and media-count rules
// are composer UI and are not ported.
//
// Not reused: `channels/analytics/platform-capabilities.registry.ts` has its
// own `postTypes`, and they have drifted from the composer's (Pinterest `pin`,
// Threads `thread`), so its first entry is not the composer's default.

import type { SupportedPlatform } from '../../../drizzle/schema/channels.schema';

/**
 * The format a channel posts as when none was chosen: the first pill the
 * 2026 composer draws. Platforms missing here fall back to `post`, as the
 * composer's STUB capabilities do.
 */
const DEFAULT_POST_TYPE: Partial<Record<SupportedPlatform, string>> = {
  // composer-v2 post-types.ts OVERRIDES
  instagram: 'feed',
  linkedin: 'post',
  twitter: 'post',
  threads: 'post',
  bluesky: 'post',
  mastodon: 'post',
  // composer platform-capabilities.ts postTypes[0]
  youtube: 'video',
  facebook: 'post',
  tiktok: 'video',
  pinterest: 'image',
  reddit: 'self',
};

/** Saved formats no longer offered, mapped to the pill that stands for them. */
const ALIASES: Partial<Record<SupportedPlatform, Record<string, string>>> = {
  instagram: { carousel: 'feed' },
};

export function defaultPostType(platform: SupportedPlatform): string {
  return DEFAULT_POST_TYPE[platform] ?? 'post';
}

/** Read the user-active post type from the platform's `platformSpecific`. */
export function getActivePostType(
  platform: SupportedPlatform,
  ps: Record<string, unknown> | undefined,
  fallback: string,
): string {
  if (!ps) return fallback;
  if (platform === 'youtube') {
    return ps.isShort ? 'short' : 'video';
  }
  const t = ps.postType as string | undefined;
  // Pinterest's old single slug 'pin' is the new 'image'.
  if (platform === 'pinterest' && t === 'pin') return 'image';
  // LinkedIn's Article is retired; an old draft is the Post it publishes as.
  if (platform === 'linkedin' && t === 'article') return 'post';
  // Threads' one-session 'carousel' tab is a Post with several items.
  if (platform === 'threads' && t === 'carousel') return 'post';
  return t ?? fallback;
}

/** The pill a saved post type lights up. */
export function resolvePostType(
  platform: SupportedPlatform,
  postType: string,
): string {
  return ALIASES[platform]?.[postType] ?? postType;
}
