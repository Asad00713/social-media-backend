import type { PostStatus } from '../drizzle/schema/posts.schema';
import type { FirstWeekStatus } from '../drizzle/schema/workspace-brand-profile.schema';

/** 'posts' reads published posts first; 'described' skips straight to drafting. */
export type FirstWeekMode = 'posts' | 'described';

/** Statuses a person may retry from (POST /retry). */
export const RETRYABLE_STATUSES: readonly FirstWeekStatus[] = [
  'failed',
  'needs_description',
  'no_tokens',
];

/**
 * A run in `reading` or `drafting` that has not touched its row for this long
 * is treated as stalled (process died before enqueueing, or the job stalled).
 */
export const STALE_RUN_MS = 10 * 60 * 1000;

/**
 * Only a workspace this young is started on a first week by a channel
 * connect/reconnect. An older (veteran) workspace gets nothing automatically:
 * no profile, no run, no charge. Describing the brand is never gated.
 */
export const FIRST_WEEK_MAX_WORKSPACE_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** BullMQ job payload. `userId` is who pays and authors; falls back to the workspace owner. */
export interface FirstWeekJobData {
  workspaceId: string;
  mode: FirstWeekMode;
  userId?: string;
}

export interface BrandInput {
  sells: string;
  voice: string[];
  audience: string;
}

export type SkipReason =
  | 'no_targets'
  | 'needs_image'
  | 'past'
  | 'already_scheduled'
  | 'queue_full'
  | 'not_found'
  | 'error';

/**
 * A first-week post's real state: the Planner's `displayStatus`
 * (posts/lib/post-status `derivePostStatus`). `partially_published` = live on
 * at least one channel and failed on another.
 */
export type FirstWeekDraftStatus = PostStatus;

export interface FirstWeekDraftTarget {
  platform: string;
  channelId: string;
  /** This channel's own state (`targetStatusOf`). */
  status: PostStatus;
  /** The live post on the platform; only while `status` is 'published'. */
  platformPostUrl: string | null;
}

export interface FirstWeekDraft {
  /** The post id (opens it in the composer). */
  id: string;
  status: FirstWeekDraftStatus;
  slot: number;
  suggestedAt: string;
  scheduledAt: string | null;
  publishedAt: string | null;
  caption: string;
  mediaUrl: string | null;
  targets: FirstWeekDraftTarget[];
  /** The first live target's url, for "View"; null until one is published. */
  permalink: string | null;
  schedulable: boolean;
  /** Why it cannot be scheduled right now; null when it can. */
  blockedReason: SkipReason | null;
}

export interface FirstWeekProfileView {
  sells: string | null;
  voice: string[];
  audience: string | null;
  source: 'posts' | 'described';
  sourceChannelId: number | null;
  sourcePlatform: string | null;
  postsRead: number;
  status: FirstWeekStatus;
  draftedCount: number;
  weekStartsOn: string | null;
  weekEndsAt: string | null;
  error: string | null;
}

export interface FirstWeekState {
  profile: FirstWeekProfileView | null;
  drafts: FirstWeekDraft[];
  hasChannels: boolean;
  /** The workspace timezone, so the client formats slots without a second request. */
  timezone: string;
  /** When the AI token pool resets (for the no_tokens card); null if unknown. */
  tokensResetAt: string | null;
}
