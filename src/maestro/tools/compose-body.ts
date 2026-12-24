// Hand-rolled on purpose: this turns Maestro's tool arguments into OUR
// composer draft shape (src/posts/composer/types/draft.types.ts), the same
// shape the web composer builds. Every mapping is ported from the composer:
// libraryItemToDraftMedia (composer/lib/library-media-item.ts), applyTemplate
// (composer-v2/lib/apply-template.ts), the thread and poll fields
// (composer/types/draft.types.ts) — keep in sync.

import type { SupportedPlatform } from '../../drizzle/schema/channels.schema';
import type { TemplateContent } from '../../drizzle/schema/media-library.schema';
import type {
  DraftMediaItem,
  PlatformOverrides,
} from '../../posts/composer/types/draft.types';
import { threadPadId } from '../../posts/composer/send-prep';
import {
  asPlatformOverrides,
  bareEntry,
  overridesMap,
  type SendOverride,
  type SendOverrideMap,
} from '../../posts/composer/send-prep/send-prep.types';

/** A Library file, as much of it as a draft entry needs. */
export interface LibraryFileLike {
  id: string;
  type: string;
  name?: string | null;
  fileUrl: string;
  width?: number | null;
  height?: number | null;
  duration?: number | null;
  pageCount?: number | null;
  fileSize?: number | null;
  altText?: string | null;
}

/** One channel's own wording and settings, as the model passes them. */
export interface PerChannelInput {
  platform: string;
  text?: string;
  settings?: Record<string, unknown>;
}

export interface PollInput {
  options: string[];
  durationMinutes?: number;
  question?: string;
}

/** The networks whose publishers walk `platformSpecific.thread`. */
export const THREAD_PLATFORMS: ReadonlySet<string> = new Set([
  'twitter',
  'threads',
  'bluesky',
  'mastodon',
]);

/** The networks with a poll format, each keeping it in its own fields. */
export const POLL_PLATFORMS: ReadonlySet<string> = new Set([
  'twitter',
  'threads',
  'mastodon',
  'linkedin',
]);

/** The networks with a first comment (`platformSpecific.firstComment`). */
export const FIRST_COMMENT_PLATFORMS: ReadonlySet<string> = new Set([
  'instagram',
  'facebook',
  'linkedin',
  'youtube',
]);

/** X polls default to a day, as the composer's poll row does. */
const DEFAULT_POLL_MINUTES = 24 * 60;
/** LinkedIn takes only these poll lengths, in days. */
const LINKEDIN_POLL_DAYS = [1, 3, 7, 14] as const;

/** "Pitch deck.pdf": a document's name with its stored file's extension. */
function documentFilename(item: LibraryFileLike): string {
  let ext = '';
  try {
    const path = new URL(item.fileUrl).pathname;
    const dot = path.lastIndexOf('.');
    if (dot > path.lastIndexOf('/')) ext = path.slice(dot).toLowerCase();
  } catch {
    // Not a URL: the name alone.
  }
  const name = item.name || 'Document';
  return name.toLowerCase().endsWith(ext) ? name : `${name}${ext}`;
}

/**
 * Library item → draft media entry, exactly as the composer's picker maps
 * it. The type is the item's OWN (image, video, gif or document): never
 * forced to an image.
 */
export function libraryItemToDraftMedia(
  item: LibraryFileLike,
  altText?: string,
): DraftMediaItem {
  const entry: Record<string, unknown> = {
    id: `library:${item.id}`,
    type: item.type,
    url: item.fileUrl,
    width: item.width ?? undefined,
    height: item.height ?? undefined,
    durationSec: item.duration ?? undefined,
    pageCount: item.pageCount ?? undefined,
    sizeBytes: item.fileSize ?? 0,
    libraryItemId: item.id,
    altText: altText ?? item.altText ?? undefined,
    // LinkedIn titles a document post with its file's name.
    ...(item.type === 'document' ? { filename: documentFilename(item) } : {}),
  };
  // The backend's DraftMediaItem type predates documents; the composer
  // stores them in the same list (LinkedIn's document post).
  return entry as unknown as DraftMediaItem;
}

/** A template's baked-in assets, as draft media (never its empty slots). */
export function templateMedia(content: TemplateContent): DraftMediaItem[] {
  return (content.media ?? []).map((m) => ({
    id: m.id,
    type: m.type,
    url: m.url,
    width: m.width,
    height: m.height,
    durationSec: m.durationSec,
    sizeBytes: m.sizeBytes ?? 0,
    ...(m.libraryItemId ? { libraryItemId: m.libraryItemId } : {}),
  }));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A copy of one platform's entry, created bare when there is none. */
function entryOf(map: SendOverrideMap, platform: string): SendOverride {
  const key = platform as SupportedPlatform;
  const existing = map[key];
  const entry: SendOverride = existing
    ? {
        ...existing,
        overrides: { ...existing.overrides },
        platformSpecific: { ...existing.platformSpecific },
      }
    : bareEntry();
  map[key] = entry;
  return entry;
}

function nearestLinkedInDays(minutes: number | undefined): number {
  const days = (minutes ?? 7 * 24 * 60) / (24 * 60);
  return LINKEDIN_POLL_DAYS.reduce((best, d) =>
    Math.abs(d - days) < Math.abs(best - days) ? d : best,
  );
}

/** Write one platform's poll the way its composer row stores it. */
function writePoll(
  platform: string,
  ps: Record<string, unknown>,
  poll: PollInput,
  caption: string,
): void {
  const options = poll.options.map((o) => o.trim()).filter(Boolean);
  ps.postType = 'poll';
  switch (platform) {
    case 'twitter':
      ps.poll = {
        options,
        durationMinutes: poll.durationMinutes ?? DEFAULT_POLL_MINUTES,
      };
      return;
    case 'threads':
      // Threads fixes every poll at 24 hours: there is no duration to send.
      ps.poll = { options };
      return;
    case 'mastodon':
      ps.poll = {
        options,
        expiresInSeconds: (poll.durationMinutes ?? DEFAULT_POLL_MINUTES) * 60,
      };
      return;
    case 'linkedin':
      ps.pollQuestion = (poll.question ?? caption).trim();
      ps.pollOptions = options;
      ps.pollDurationDays = nearestLinkedInDays(poll.durationMinutes);
      return;
  }
}

export interface PerPlatformInput {
  /** What the draft already holds (an update), or nothing (a new post). */
  stored?: PlatformOverrides;
  /** The platforms the post goes to, in order. */
  platforms: string[];
  /** The caption, for a LinkedIn poll's question when none was given. */
  caption: string;
  template?: Pick<TemplateContent, 'platformSettings' | 'firstComments'>;
  firstComment?: string;
  /** Posts 2..n of a thread; post 1 is always the caption. */
  thread?: string[];
  poll?: PollInput;
  perChannel?: PerChannelInput[];
}

export interface PerPlatformResult {
  perPlatform: PlatformOverrides;
  /** What was asked for but has no place on any of the post's platforms. */
  ignored: string[];
}

/**
 * Each platform's entry: the stored one, then the template's settings and
 * first comments (template winning per key, as applyTemplate merges), then
 * the first comment, thread, poll and per-channel wording and settings the
 * model asked for. Platforms the post does not go to keep what they had.
 */
export function buildPerPlatform(input: PerPlatformInput): PerPlatformResult {
  const map: SendOverrideMap = { ...(overridesMap(input.stored) ?? {}) };
  const on = new Set(input.platforms);
  const ignored: string[] = [];

  const settings = input.template?.platformSettings;
  const comments = input.template?.firstComments;
  for (const platform of input.platforms) {
    const saved = isRecord(settings) ? settings[platform] : undefined;
    const comment = isRecord(comments) ? comments[platform] : undefined;
    if (!isRecord(saved) && !(typeof comment === 'string' && comment)) {
      continue;
    }
    const entry = entryOf(map, platform);
    entry.platformSpecific = {
      ...entry.platformSpecific,
      ...(isRecord(saved) ? saved : {}),
      ...(typeof comment === 'string' && comment
        ? { firstComment: comment }
        : {}),
    };
  }

  if (input.firstComment !== undefined) {
    const targets = input.platforms.filter((p) =>
      FIRST_COMMENT_PLATFORMS.has(p),
    );
    if (targets.length === 0) ignored.push('firstComment');
    for (const platform of targets) {
      entryOf(map, platform).platformSpecific.firstComment = input.firstComment;
    }
  }

  if (input.thread?.length) {
    const targets = input.platforms.filter((p) => THREAD_PLATFORMS.has(p));
    if (targets.length === 0) ignored.push('thread');
    const posts = [
      { id: threadPadId(0), text: input.caption },
      ...input.thread.map((text, i) => ({ id: threadPadId(i + 1), text })),
    ];
    for (const platform of targets) {
      const ps = entryOf(map, platform).platformSpecific;
      ps.postType = 'thread';
      ps.thread = posts;
    }
  }

  if (input.poll) {
    const targets = input.platforms.filter((p) => POLL_PLATFORMS.has(p));
    if (targets.length === 0) ignored.push('poll');
    for (const platform of targets) {
      writePoll(
        platform,
        entryOf(map, platform).platformSpecific,
        input.poll,
        input.caption,
      );
    }
  }

  for (const own of input.perChannel ?? []) {
    if (!on.has(own.platform)) {
      ignored.push(`perChannel.${own.platform}`);
      continue;
    }
    const entry = entryOf(map, own.platform);
    if (typeof own.text === 'string') {
      entry.inheritsFromBase = false;
      entry.overrides = { ...entry.overrides, text: own.text };
    }
    if (isRecord(own.settings)) {
      entry.platformSpecific = { ...entry.platformSpecific, ...own.settings };
    }
  }

  return { perPlatform: asPlatformOverrides(map), ignored };
}
