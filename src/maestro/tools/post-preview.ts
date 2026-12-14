/**
 * The post-preview card contract — what `create_post` / `schedule_post` hand
 * the frontend BEFORE anything is written.
 *
 * Maestro composes a post the way the composer does, but the user commits it:
 * the tool's first call returns a proposal, the panel renders it as a preview
 * card (channel tabs, caption, media) with Save / Schedule / Publish, and only
 * the user's click — or an explicit instruction in words — writes a post.
 *
 * The proposal is persisted on the assistant message (`maestroPostPreview`),
 * and a card click names that message rather than re-sending the post. The
 * server reads the proposal back from its own record, so the click cannot
 * change what is posted, only which of the three things happens to it.
 *
 * Everything read back from metadata is untrusted input: it has been through
 * the database, so `isPostPreview` checks its shape and the tool re-validates
 * its arguments against its own schema before anything runs.
 */

/** `kind` of a tool result that is a preview card. */
export const POST_PREVIEW_KIND = 'post_preview';

/** What the model proposed. The card leads with the matching button. */
export type PostPreviewIntent = 'draft' | 'schedule';

/** The three buttons on the card. */
export const POST_CARD_ACTIONS = ['save', 'schedule', 'publish'] as const;
export type PostCardAction = (typeof POST_CARD_ACTIONS)[number];

/** One target channel, with what the card needs to draw its tab. */
export interface PostPreviewChannel {
  /** The channel id as a number-string — the same id `list_channels` gives. */
  id: string;
  platform: string;
  /** The name the app shows for the channel. */
  name: string;
  username: string | null;
  avatarUrl: string | null;
}

/**
 * The post itself, exactly as the tool would write it. Field names match the
 * tools' own arguments, so a stored proposal IS the argument set the commit
 * re-runs with.
 */
export interface PostPreviewProposal {
  content: string;
  channelIds: string[];
  /** Public image URLs (v1 is image-only). */
  mediaUrls: string[];
  /** ISO-8601 UTC instant, or null when no time was stated. */
  scheduledAt: string | null;
}

/** The card, as persisted on the message and as the frontend reads it. */
export interface PostPreview {
  intent: PostPreviewIntent;
  proposal: PostPreviewProposal;
  /**
   * `proposal.scheduledAt` in the workspace's zone — "Tue, Dec 15, 5:00 PM".
   * Pre-formatted for the same reason the Planner tools do it: the picker is
   * pre-filled with this, and the user must see the time they said.
   */
  scheduledAtLabel: string | null;
  /** The IANA zone the label (and any wall-clock time) was read in. */
  timeZone: string;
  channels: PostPreviewChannel[];
}

/** A preview as a tool returns it: the card plus the model's instruction. */
export interface PostPreviewResult extends PostPreview {
  kind: typeof POST_PREVIEW_KIND;
  ok: true;
  instruction: string;
}

/**
 * The record that a preview has been used. Written atomically (first click
 * wins) before the write it guards, so a double click, a second tab or a
 * replayed request cannot turn one proposal into two posts.
 */
export interface PostPreviewCommit {
  /**
   * What the preview became. `superseded`: a newer preview in the same chat
   * replaced it, so its buttons are closed and it can never be committed.
   */
  action: PostCardAction | 'superseded';
  at: string;
  /** Set once the write succeeded; absent while it is in flight. */
  postId?: string;
  /** `superseded` only: the message holding the newer preview. */
  supersededBy?: string;
  /**
   * `schedule` only: the instant the post was scheduled for (ISO). Lets a
   * retried direct schedule of the same post at the same time be refused.
   */
  scheduledAt?: string;
  /**
   * The write failed in a way that does not prove nothing was saved (e.g.
   * the queue failed AFTER the post committed). The claim is KEPT, so a retry
   * cannot make a duplicate; the user is told to check the Planner.
   */
  unknown?: true;
}

/** Metadata key holding the preview on its assistant message. */
export const PREVIEW_META_KEY = 'maestroPostPreview';
/** Metadata key holding the commit claim on the preview's message. */
export const COMMIT_META_KEY = 'maestroPostCommit';
/**
 * Metadata key on a confirm card raised FROM a preview card's button, naming
 * the preview message — so approving that card can claim the preview.
 */
export const PREVIEW_SOURCE_META_KEY = 'maestroPostPreviewSource';

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function isPreviewChannel(value: unknown): value is PostPreviewChannel {
  if (!value || typeof value !== 'object') return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.id === 'string' &&
    typeof c.platform === 'string' &&
    typeof c.name === 'string' &&
    (c.username === null || typeof c.username === 'string') &&
    (c.avatarUrl === null || typeof c.avatarUrl === 'string')
  );
}

/** True when `value` is a well-formed preview (used on the read-back path). */
export function isPostPreview(value: unknown): value is PostPreview {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const p = v.proposal as Record<string, unknown> | undefined;
  return (
    (v.intent === 'draft' || v.intent === 'schedule') &&
    !!p &&
    typeof p === 'object' &&
    typeof p.content === 'string' &&
    isStringArray(p.channelIds) &&
    p.channelIds.length > 0 &&
    isStringArray(p.mediaUrls) &&
    (p.scheduledAt === null || typeof p.scheduledAt === 'string') &&
    (v.scheduledAtLabel === null || typeof v.scheduledAtLabel === 'string') &&
    typeof v.timeZone === 'string' &&
    Array.isArray(v.channels) &&
    v.channels.every(isPreviewChannel)
  );
}

/** Strip a preview down to exactly the documented shape. */
export function storedPreview(preview: PostPreview): PostPreview {
  return {
    intent: preview.intent,
    proposal: {
      content: preview.proposal.content,
      channelIds: [...preview.proposal.channelIds],
      mediaUrls: [...preview.proposal.mediaUrls],
      scheduledAt: preview.proposal.scheduledAt,
    },
    scheduledAtLabel: preview.scheduledAtLabel,
    timeZone: preview.timeZone,
    channels: preview.channels.map((c) => ({
      id: c.id,
      platform: c.platform,
      name: c.name,
      username: c.username,
      avatarUrl: c.avatarUrl,
    })),
  };
}

/** True when a stored commit claim is present. */
export function isPostPreviewCommit(
  value: unknown,
): value is PostPreviewCommit {
  if (!value || typeof value !== 'object') return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.action === 'string' &&
    ([...POST_CARD_ACTIONS, 'superseded'] as string[]).includes(c.action) &&
    typeof c.at === 'string' &&
    (c.postId === undefined || typeof c.postId === 'string')
  );
}

/**
 * The tool arguments a stored proposal stands for.
 *
 * `scheduledAt` is passed explicitly — the caller decides whether this run
 * carries a time — and omitted rather than passed as null: the tools' schemas
 * take an optional string, and a null would fail re-validation.
 */
export function proposalArgs(
  proposal: PostPreviewProposal,
  scheduledAt: string | null,
): Record<string, unknown> {
  return {
    content: proposal.content,
    channelIds: [...proposal.channelIds],
    mediaUrls: [...proposal.mediaUrls],
    ...(scheduledAt ? { scheduledAt } : {}),
  };
}
