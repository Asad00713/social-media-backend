import type { BrandProfileRow } from '../../drizzle/schema/workspace-brand-profile.schema';
import {
  POST_STATUSES,
  type PostStatus,
} from '../../drizzle/schema/posts.schema';
import {
  derivePostStatus,
  targetStatusOf,
  type TargetLike,
} from '../../posts/lib/post-status';
import type {
  FirstWeekDraft,
  FirstWeekProfileView,
  SkipReason,
} from '../first-week.types';
import { IMAGE_REQUIRED_PLATFORMS } from './first-week-targets';

/** The columns of a `posts` row the first-week view needs (a PostRow is assignable). */
export interface FirstWeekPostLike {
  id: string;
  status: string;
  content: string | null;
  mediaItems: unknown;
  targets: unknown;
  scheduledAt: Date | null;
  /** Optional so callers that only list drafts need not select it. */
  publishedAt?: Date | null;
  metadata: unknown;
}

/** A stored status we do not know reads as the post's own column would: a draft. */
const asPostStatus = (v: string): PostStatus =>
  (POST_STATUSES as readonly string[]).includes(v)
    ? (v as PostStatus)
    : 'draft';

const meta = (row: FirstWeekPostLike): Record<string, unknown> =>
  row.metadata && typeof row.metadata === 'object'
    ? (row.metadata as Record<string, unknown>)
    : {};

export function slotOf(row: FirstWeekPostLike): number | null {
  const slot = meta(row).firstWeekSlot;
  return Number.isInteger(slot) ? (slot as number) : null;
}

/**
 * Why a draft cannot be scheduled right now, or null. The order is the
 * order a person would fix things in, and `already_scheduled` wins because
 * nothing else matters for a post that has already left 'draft'.
 */
export function blockedReasonOf(
  d: {
    status: string;
    targets: unknown[];
    hasMedia: boolean;
    platforms: string[];
    suggestedAt: Date;
  },
  now: Date,
): SkipReason | null {
  if (d.status !== 'draft') return 'already_scheduled';
  if (d.targets.length === 0) return 'no_targets';
  const needsImage = d.platforms.some((p) =>
    (IMAGE_REQUIRED_PLATFORMS as readonly string[]).includes(p),
  );
  if (needsImage && !d.hasMedia) return 'needs_image';
  if (d.suggestedAt.getTime() <= now.getTime()) return 'past';
  return null;
}

export function toDraftView(
  row: FirstWeekPostLike,
  now: Date,
): FirstWeekDraft | null {
  const slot = slotOf(row);
  const suggestedRaw = meta(row).suggestedAt;
  const suggestedAt =
    typeof suggestedRaw === 'string' ? new Date(suggestedRaw) : null;
  if (slot === null || !suggestedAt || Number.isNaN(suggestedAt.getTime())) {
    return null;
  }

  const rawTargets: unknown[] = Array.isArray(row.targets) ? row.targets : [];
  const asText = (v: unknown): string => (typeof v === 'string' ? v : '');
  const postStatus = asPostStatus(row.status);
  const stored = rawTargets.map((t) => {
    const target = (t ?? {}) as {
      platform?: unknown;
      channelId?: unknown;
      status?: unknown;
      publishStatus?: unknown;
      platformPostUrl?: unknown;
    };
    // Same reading of the two status fields as the Planner (present-post.ts).
    const like: TargetLike = {
      status: typeof target.status === 'string' ? target.status : undefined,
      publishStatus:
        typeof target.publishStatus === 'string'
          ? target.publishStatus
          : undefined,
    };
    return { target, like };
  });
  const targets = stored.map(({ target, like }) => {
    const status = targetStatusOf(like, postStatus);
    const url = asText(target.platformPostUrl);
    return {
      platform: asText(target.platform),
      channelId: asText(target.channelId),
      status,
      // A link only to a post that is live: a stale url never rides a retry.
      platformPostUrl: status === 'published' && url !== '' ? url : null,
    };
  });
  const media: unknown[] = Array.isArray(row.mediaItems) ? row.mediaItems : [];
  const firstUrl = (media[0] as { url?: unknown } | null | undefined)?.url;
  const mediaUrl = typeof firstUrl === 'string' ? firstUrl : null;

  const blockedReason = blockedReasonOf(
    {
      status: row.status,
      targets,
      hasMedia: mediaUrl !== null,
      platforms: targets.map((t) => t.platform),
      suggestedAt,
    },
    now,
  );

  return {
    id: row.id,
    // The post's real state, partly-published included (derivePostStatus is
    // what the Planner shows), so a failed post never reads "Scheduled".
    status: derivePostStatus(
      postStatus,
      stored.map((s) => s.like),
    ),
    slot,
    suggestedAt: suggestedAt.toISOString(),
    scheduledAt: row.scheduledAt ? row.scheduledAt.toISOString() : null,
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
    caption: row.content ?? '',
    mediaUrl,
    targets,
    permalink: targets.find((t) => t.platformPostUrl)?.platformPostUrl ?? null,
    schedulable: blockedReason === null,
    blockedReason,
  };
}

export function toProfileView(row: BrandProfileRow): FirstWeekProfileView {
  return {
    sells: row.sells,
    voice: row.voice ?? [],
    audience: row.audience,
    source: row.source,
    sourceChannelId: row.sourceChannelId ?? null,
    sourcePlatform: row.sourcePlatform,
    postsRead: row.postsRead,
    status: row.status,
    draftedCount: row.draftedCount,
    weekStartsOn: row.weekStartsOn,
    weekEndsAt: row.weekEndsAt ? row.weekEndsAt.toISOString() : null,
    error: row.error,
  };
}
