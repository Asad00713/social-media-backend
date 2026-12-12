/**
 * The one table of hard limits the AI writes against. The prompt states these
 * numbers (render-skill.ts) and the post-check enforces them (post-check.ts),
 * so the two cannot disagree.
 *
 * Counting goes through the publishers' own `textLength`, the same rule the
 * composer's counter and every publisher's validate() use: X weighs a URL as
 * 23, Threads counts an emoji by its UTF-8 bytes, Bluesky counts graphemes.
 *
 * The hashtag caps are the legacy routes' `HASHTAG_CAPS` (prompts/index.ts),
 * so both writing paths cap the same. Sources: the per-platform brief
 * (2026-12), platform docs where they exist.
 */

import { textLength } from '../../posts/publishers/text-length';
import { HASHTAG_CAPS } from '../prompts';
import {
  AI_WRITE_PLATFORMS,
  type AiPlatform,
  type CaptionSurface,
} from './skill-types';

export { AI_WRITE_PLATFORMS };
export type { AiPlatform };

export interface PlatformLimits {
  /** The body's cap when the client sends none, in the platform's count. */
  body: number;
  /** The most the platform ever takes; a client limit above it is clamped. */
  bodyMax: number;
  /** The title's cap, for the platforms that have one. */
  title?: number;
  /** The most hashtags a post may carry. */
  hashtags: number;
  /** The most links a post may carry; unset is no cap. */
  links?: number;
  /** Characters the platform refuses. */
  forbiddenChars?: readonly string[];
}

export const AI_PLATFORM_LIMITS: Record<AiPlatform, PlatformLimits> = {
  // 280 on a free account; Premium takes 25,000, which only the client knows.
  twitter: { body: 280, bodyMax: 25_000, hashtags: HASHTAG_CAPS.twitter },
  linkedin: { body: 3000, bodyMax: 3000, hashtags: HASHTAG_CAPS.linkedin },
  facebook: { body: 63_206, bodyMax: 63_206, hashtags: HASHTAG_CAPS.facebook },
  // The app shows 5 hashtags since Dec 2025, whatever the API accepts.
  instagram: { body: 2200, bodyMax: 2200, hashtags: HASHTAG_CAPS.instagram },
  // More than 5 links fails (Dec 2025); one topic tag counts.
  threads: {
    body: 500,
    bodyMax: 500,
    hashtags: HASHTAG_CAPS.threads,
    links: 5,
  },
  // Pinterest's UI cuts the description at 500 (the API takes 800): the AI
  // writes to 500 whatever the client says.
  pinterest: {
    body: 500,
    bodyMax: 500,
    title: 100,
    hashtags: HASHTAG_CAPS.pinterest,
  },
  // Both fields refuse `<` and `>`; up to 3 hashtags show above the title.
  youtube: {
    body: 5000,
    bodyMax: 5000,
    title: 100,
    hashtags: HASHTAG_CAPS.youtube,
    forbiddenChars: ['<', '>'],
  },
  tiktok: { body: 2200, bodyMax: 2200, hashtags: HASHTAG_CAPS.tiktok },
  bluesky: { body: 300, bodyMax: 300, hashtags: HASHTAG_CAPS.bluesky },
  // Set per instance (default 500); the client sends the instance's own.
  mastodon: { body: 500, bodyMax: 100_000, hashtags: HASHTAG_CAPS.mastodon },
};

/** Surfaces whose limits differ from the platform's. */
const SURFACE_LIMITS: Partial<
  Record<AiPlatform, Partial<Record<CaptionSurface, Partial<PlatformLimits>>>>
> = {
  // A photo post takes 4,000; a video caption 2,200.
  tiktok: { photo: { body: 4000, bodyMax: 4000 } },
};

export function isAiPlatform(platform: string): platform is AiPlatform {
  return (AI_WRITE_PLATFORMS as readonly string[]).includes(platform);
}

export function limitsFor(
  platform: AiPlatform,
  surface?: CaptionSurface,
): PlatformLimits {
  const base = AI_PLATFORM_LIMITS[platform];
  const over = surface ? SURFACE_LIMITS[platform]?.[surface] : undefined;
  return over ? { ...base, ...over } : base;
}

/**
 * The body cap to write against: the client's limit when it sends one (a
 * Mastodon instance's, an X Premium account's), never past what the
 * platform takes.
 */
export function effectiveCap(
  platform: AiPlatform,
  surface?: CaptionSurface,
  maxChars?: number,
): number {
  const limits = limitsFor(platform, surface);
  return Math.min(maxChars ?? limits.body, limits.bodyMax);
}

/** How the platform counts `text`. */
export function countLength(platform: string, text: string): number {
  return textLength(platform, text);
}
