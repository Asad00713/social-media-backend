import { z } from 'zod';
import type { AgentToolDefinition } from '../maestro.types';
import { READ, type ToolPolicy } from './tool-policy';
import {
  SUPPORTED_PLATFORMS,
  type SupportedPlatform,
} from '../../drizzle/schema/channels.schema';
import { PLATFORM_CAPABILITIES } from '../../channels/analytics/platform-capabilities.registry';
import type { ComposerCapabilities } from '../../posts/composer/types/composer-capabilities.types';
import {
  defaultPostType,
  getActivePostType,
  resolvePostType,
} from '../../posts/composer/send-prep/post-types';
import {
  POLL_POST_TYPE,
  THREAD_POST_TYPE,
} from '../../posts/publishers/post-format';
import {
  AI_PLATFORM_LIMITS,
  isAiPlatform,
} from '../../ai/skills/platform-limits';
import {
  INSTAGRAM_MAX_HASHTAGS,
  INSTAGRAM_MAX_MENTIONS,
} from '../../posts/publishers/instagram.publisher';
import { THREADS_MAX_MEDIA } from '../../posts/publishers/threads.publisher';
import {
  MAX_SHORT_DURATION_SEC,
  MAX_TAGS_LENGTH,
} from '../../posts/publishers/youtube.publisher';
import { PINTEREST_MAX_DESCRIPTION } from '../../posts/publishers/pinterest.publisher';
import {
  INSTAGRAM_ALT_TEXT_MAX_CHARS,
  INSTAGRAM_CAROUSEL_MAX_ITEMS,
} from '../../channels/services/instagram.service';
import { THREADS_ALT_TEXT_MAX_CHARS } from '../../channels/services/threads.service';

/**
 * platform_requirements: OUR rules for a platform (caption length, hashtag
 * and mention caps, media counts, types, sizes, durations, ratios), so the
 * model stops web-searching numbers the app already enforces.
 *
 * Nothing here is typed twice. Every value is read from the table the app
 * already runs on:
 *  - the composer registry (`PLATFORM_CAPABILITIES[p].composer`: formats,
 *    character limits, media constraints, required fields);
 *  - the AI writing limits (`AI_PLATFORM_LIMITS`: what the caption counts,
 *    the hashtag norms and hard caps, link caps, forbidden characters);
 *  - the publishers' own constants where a publisher enforces a different
 *    number than the registry says (Instagram's 30 hashtags and 20 mentions,
 *    Threads' 20 carousel items, YouTube Shorts' 3 minutes, Pinterest's API
 *    description cap) — the publisher wins: it is what refuses the post.
 * A value none of those model is left out rather than guessed.
 */

/** The platforms with a composer registry entry: the ones we publish to. */
export const REQUIREMENT_PLATFORMS: SupportedPlatform[] =
  SUPPORTED_PLATFORMS.filter((p) =>
    Boolean(PLATFORM_CAPABILITIES[p]?.composer),
  );

const POLICY: ToolPolicy = READ;

export interface PlatformRequirements {
  platform: SupportedPlatform;
  /** The format these apply to (the default one when none was asked). */
  format: string;
  /** Every format the composer offers for this platform. */
  formats: string[];
  caption?: {
    maxLength: number;
    /** What the limit counts. YouTube's description is UTF-8 bytes. */
    unit: 'chars' | 'bytes';
    /** Characters the platform refuses. */
    forbiddenCharacters?: string[];
  };
  title?: { maxLength: number };
  description?: { maxLength: number; apiMaxLength?: number };
  firstComment?: { maxLength: number };
  hashtags?: {
    /** The platform refuses the post above this. */
    max?: number;
    /** The most the platform keeps or shows; extra tags are trimmed. */
    keptMax?: number;
    /** Our writing norm: the most a caption should carry. */
    recommendedMax?: number;
    /** YouTube tags: all of them together, in YouTube's count. */
    tagsMaxTotalLength?: number;
  };
  mentions?: { max: number };
  links?: { max: number };
  altText?: { maxLength: number };
  media: {
    requires?: 'image' | 'video';
    image?: {
      maxCount: number;
      maxSizeMB: number;
      allowedTypes: string[];
      aspectRatios?: string[];
    };
    video?: {
      maxCount: number;
      maxSizeMB: number;
      maxDurationSec: number;
      minDurationSec?: number;
      allowedTypes: string[];
      aspectRatios?: string[];
    };
    carouselMaxItems?: number;
    requiresThumbnail?: boolean;
  };
  supports: {
    title: boolean;
    firstComment: boolean;
    thread: boolean;
    poll: boolean;
    location: boolean;
    mentions: boolean;
    linkPreview: boolean;
  };
  requiredFields: string[];
}

export type PlatformRequirementsResult =
  | ({ kind: 'platform_requirements'; ok: true } & PlatformRequirements)
  | {
      kind: 'platform_requirements';
      ok: false;
      message: string;
      formats?: string[];
    };

/** A saved format slug as the composer's pill names it. */
function normalizeFormat(platform: SupportedPlatform, format: string): string {
  const active =
    platform === 'youtube'
      ? format
      : getActivePostType(platform, { postType: format }, format);
  return resolvePostType(platform, active);
}

/** The formats the composer offers for a platform, default first. */
export function formatsOf(platform: SupportedPlatform): string[] {
  const caps = PLATFORM_CAPABILITIES[platform]?.composer;
  if (!caps) return [];
  const out = [
    defaultPostType(platform),
    ...caps.postTypes.map((t) => normalizeFormat(platform, t)),
    ...(caps.supportsThread ? [THREAD_POST_TYPE] : []),
    ...(caps.supportsPoll ? [POLL_POST_TYPE] : []),
  ];
  return [...new Set(out)];
}

/** Publisher constants that override the registry, per platform. */
function publisherOverrides(
  platform: SupportedPlatform,
  format: string,
  out: PlatformRequirements,
): void {
  if (platform === 'instagram') {
    out.hashtags = { ...out.hashtags, max: INSTAGRAM_MAX_HASHTAGS };
    out.mentions = { max: INSTAGRAM_MAX_MENTIONS };
    out.media.carouselMaxItems = INSTAGRAM_CAROUSEL_MAX_ITEMS;
    out.altText = { maxLength: INSTAGRAM_ALT_TEXT_MAX_CHARS };
  }
  if (platform === 'threads') {
    out.media.carouselMaxItems = THREADS_MAX_MEDIA;
    if (out.media.image) out.media.image.maxCount = THREADS_MAX_MEDIA;
    out.altText = { maxLength: THREADS_ALT_TEXT_MAX_CHARS };
  }
  if (platform === 'youtube') {
    out.hashtags = { ...out.hashtags, tagsMaxTotalLength: MAX_TAGS_LENGTH };
    if (format === 'short' && out.media.video) {
      out.media.video.maxDurationSec = MAX_SHORT_DURATION_SEC;
    }
  }
  if (platform === 'pinterest' && out.description) {
    out.description.apiMaxLength = PINTEREST_MAX_DESCRIPTION;
  }
}

function mediaOf(caps: ComposerCapabilities): PlatformRequirements['media'] {
  const m = caps.mediaConstraints;
  const media: PlatformRequirements['media'] = {};
  if (m.requiresMediaOfType) media.requires = m.requiresMediaOfType;
  if (m.imageMaxCount > 0) {
    media.image = {
      maxCount: m.imageMaxCount,
      maxSizeMB: m.imageMaxSizeMB,
      allowedTypes: [...m.imageAllowedTypes],
      ...(m.imageAspectRatios.length
        ? { aspectRatios: [...m.imageAspectRatios] }
        : {}),
    };
  }
  if (m.videoMaxCount > 0) {
    media.video = {
      maxCount: m.videoMaxCount,
      maxSizeMB: m.videoMaxSizeMB,
      maxDurationSec: m.videoMaxDurationSec,
      ...(m.videoMinDurationSec !== undefined
        ? { minDurationSec: m.videoMinDurationSec }
        : {}),
      allowedTypes: [...m.videoAllowedTypes],
      ...(m.videoAspectRatios.length
        ? { aspectRatios: [...m.videoAspectRatios] }
        : {}),
    };
  }
  if (m.carouselMaxCount !== undefined)
    media.carouselMaxItems = m.carouselMaxCount;
  if (m.requiresThumbnail) media.requiresThumbnail = true;
  return media;
}

/** The requirements of a platform (and format), or a refusal. Pure. */
export function platformRequirements(
  platformArg: unknown,
  formatArg?: unknown,
): PlatformRequirementsResult {
  const platform = platformArg as SupportedPlatform;
  const caps = REQUIREMENT_PLATFORMS.includes(platform)
    ? PLATFORM_CAPABILITIES[platform]?.composer
    : undefined;
  if (!caps) {
    return {
      kind: 'platform_requirements',
      ok: false,
      message: `No posting rules for "${String(platformArg)}". Platforms: ${REQUIREMENT_PLATFORMS.join(', ')}.`,
    };
  }
  const formats = formatsOf(platform);
  const asked =
    typeof formatArg === 'string' && formatArg.trim()
      ? normalizeFormat(platform, formatArg.trim().toLowerCase())
      : formats[0];
  if (!formats.includes(asked)) {
    return {
      kind: 'platform_requirements',
      ok: false,
      message: `${platform} has no "${String(formatArg)}" format.`,
      formats,
    };
  }

  const ai = isAiPlatform(platform) ? AI_PLATFORM_LIMITS[platform] : undefined;
  const out: PlatformRequirements = {
    platform,
    format: asked,
    formats,
    media: mediaOf(caps),
    supports: {
      title: caps.supportsTitle,
      firstComment: caps.supportsFirstComment,
      thread: caps.supportsThread,
      poll: caps.supportsPoll,
      location: caps.supportsLocation,
      mentions: caps.supportsMentions,
      linkPreview: caps.supportsLinkPreview,
    },
    requiredFields: [...caps.requiredFields],
  };

  // The caption: the body where there is one, else the description (YouTube,
  // Pinterest). The AI table's `bodyMax` is the most the platform takes
  // (X Premium's 25,000); the registry's figure is the default account's.
  if (caps.supportsBody && caps.maxCharsBody > 0) {
    out.caption = {
      maxLength: caps.maxCharsBody,
      unit: ai?.unit ?? 'chars',
      ...(ai?.forbiddenChars?.length
        ? { forbiddenCharacters: [...ai.forbiddenChars] }
        : {}),
    };
  } else if (caps.supportsDescription && caps.maxCharsDescription) {
    out.caption = {
      maxLength: caps.maxCharsDescription,
      unit: ai?.unit ?? 'chars',
      ...(ai?.forbiddenChars?.length
        ? { forbiddenCharacters: [...ai.forbiddenChars] }
        : {}),
    };
  }
  if (caps.supportsTitle && caps.maxCharsTitle) {
    out.title = { maxLength: caps.maxCharsTitle };
  }
  if (caps.supportsDescription && caps.maxCharsDescription) {
    out.description = { maxLength: caps.maxCharsDescription };
  }
  if (caps.supportsFirstComment && caps.maxCharsFirstComment) {
    out.firstComment = { maxLength: caps.maxCharsFirstComment };
  }
  if (caps.supportsHashtags && ai) {
    out.hashtags = {
      ...(ai.hardHashtags !== undefined ? { keptMax: ai.hardHashtags } : {}),
      recommendedMax: ai.hashtags,
    };
  }
  if (ai?.links !== undefined) out.links = { max: ai.links };

  publisherOverrides(platform, asked, out);
  return { kind: 'platform_requirements', ok: true, ...out };
}

export function createPlatformRequirementsTools(): AgentToolDefinition[] {
  return [
    {
      name: 'platform_requirements',
      description:
        "Schedura's own posting rules for a platform: caption length (and what " +
        'it counts), title / description / first-comment limits, hashtag and ' +
        'mention caps, how many images or videos, allowed file types, sizes, ' +
        'video durations and aspect ratios, and required fields. These are the ' +
        'limits the app itself checks when the post is sent. Call it BEFORE ' +
        "writing or checking a post against a platform's limits, instead of " +
        'web_search. hashtags.max is refused above; keptMax is the most the ' +
        'platform keeps; recommendedMax is our writing norm. Read-only. ' +
        'In a long task (e.g. "make me an Instagram post"), call update_plan first, then this.',
      inputSchema: {
        platform: z
          .enum(
            REQUIREMENT_PLATFORMS as [
              SupportedPlatform,
              ...SupportedPlatform[],
            ],
          )
          .describe('The platform.'),
        format: z
          .string()
          .max(30)
          .optional()
          .describe(
            'The format, e.g. feed, reel, story (Instagram), video or short (YouTube), post, thread, poll. Omit for the default; an unknown one returns the list.',
          ),
      },
      policy: POLICY,
      handler: (args) =>
        Promise.resolve(platformRequirements(args.platform, args.format)),
    },
  ];
}
