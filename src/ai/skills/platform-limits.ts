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

import { textLength, utf8Bytes } from '../../posts/publishers/text-length';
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
  /** The most hashtags the prompt asks for: a style norm (HASHTAG_CAPS). */
  hashtags: number;
  /**
   * A cap the platform itself enforces (Instagram and TikTok show 5,
   * Threads keeps one topic tag). Only this one is enforced by deleting tags,
   * and only from the trailing tag run; everywhere else the norm is a prompt
   * rule and the person's hashtags are never deleted.
   */
  hardHashtags?: number;
  /** What the body cap counts. YouTube's description limit is UTF-8 bytes. */
  unit?: 'chars' | 'bytes';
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
  instagram: {
    body: 2200,
    bodyMax: 2200,
    hashtags: HASHTAG_CAPS.instagram,
    hardHashtags: 5,
  },
  // More than 5 links fails (Dec 2025); one topic tag counts.
  threads: {
    body: 500,
    bodyMax: 500,
    hashtags: HASHTAG_CAPS.threads,
    hardHashtags: 1,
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
  // The description's 5000 is BYTES (youtube.publisher.ts); the title's 100
  // is characters.
  youtube: {
    body: 5000,
    bodyMax: 5000,
    unit: 'bytes',
    title: 100,
    hashtags: HASHTAG_CAPS.youtube,
    forbiddenChars: ['<', '>'],
  },
  tiktok: {
    body: 2200,
    bodyMax: 2200,
    hashtags: HASHTAG_CAPS.tiktok,
    hardHashtags: 5,
  },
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

/**
 * How the platform counts a body. The publishers' `textLength`, except a
 * YouTube description, which its publisher checks in UTF-8 bytes (an Urdu
 * letter is 2, an emoji 4).
 */
export function countLength(platform: string, text: string): number {
  return platform === 'youtube' ? utf8Bytes(text) : textLength(platform, text);
}

/** A title's length: code points, as the YouTube publisher counts it. */
export function titleLength(text: string): number {
  return Array.from(text).length;
}
