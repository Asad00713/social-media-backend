import type { ToolContext } from '../maestro.types';
import {
  COMMIT_META_KEY,
  PREVIEW_META_KEY,
  isPostPreview,
  isPostPreviewCommit,
  type PostCardAction,
  type PostPreview,
  type PostPreviewCommit,
} from './post-preview';

/**
 * The one place a post preview is claimed before a post is written from it.
 *
 * Every write the compose tools make — a card click, an approved confirm card,
 * or the model acting on "yes, save it" typed in chat — goes through here, so
 * one preview makes at most one post whichever of those gets there first. The
 * claim is a single conditional UPDATE (`claimMessageMetadataKey`), so it holds
 * against a double click or a second tab, not just against a second request
 * that arrives later.
 */

/** What the ledger needs from the conversation store. */
export interface PreviewStore {
  getRecentMessages(
    conversationId: string,
    count?: number,
  ): Promise<{ id: string; role: string; metadata: unknown }[]>;
  claimMessageMetadataKey(
    messageId: string,
    key: string,
    value: Record<string, unknown>,
  ): Promise<boolean>;
  setMessageMetadataKey(
    messageId: string,
    key: string,
    value: Record<string, unknown> | null,
  ): Promise<void>;
}

/** How far back a preview can still be acted on — the replayed history. */
export const PREVIEW_WINDOW = 20;

/** The parts of a post that make two proposals "the same post". */
export interface ProposalShape {
  content: string;
  channelIds: string[];
  mediaUrls: string[];
}

export function sameProposal(a: ProposalShape, b: ProposalShape): boolean {
  const sorted = (ids: string[]) => [...ids].sort().join(',');
  return (
    a.content.trim() === b.content.trim() &&
    sorted(a.channelIds) === sorted(b.channelIds) &&
    a.mediaUrls.join('\n') === b.mediaUrls.join('\n')
  );
}

export interface PreviewClaim {
  previewId: string;
  commit: PostPreviewCommit;
}

export type ClaimResult =
  | { ok: true; claims: PreviewClaim[] }
  | { ok: false; message: string };

export const PREVIEW_ALREADY_USED =
  'That preview was already used, so nothing new was created.';
export const PREVIEW_SUPERSEDED =
  'This draft was replaced by a newer version — use the latest card.';

/** What to tell someone acting on a preview that is no longer open. */
export function usedPreviewText(commit: unknown): string {
  return isPostPreviewCommit(commit) && commit.action === 'superseded'
    ? PREVIEW_SUPERSEDED
    : PREVIEW_ALREADY_USED;
}
const NO_PREVIEW =
  'There is no open preview of this post to confirm. Call the tool WITHOUT confirmed so the user sees the preview and decides.';
const NOT_THIS_PREVIEW =
  'That confirmation does not match the preview it came from, so nothing was created. Ask me to draft the post again.';
const PREVIEW_GONE =
  'That preview is too far back in this chat to act on. Ask me to draft the post again.';

type Msg = { id: string; role: string; metadata: unknown };

function metaOf(m: Msg): Record<string, unknown> {
  return (m.metadata ?? {}) as Record<string, unknown>;
}

function openPreview(m: Msg): PostPreview | null {
  const meta = metaOf(m);
  const preview = meta[PREVIEW_META_KEY];
  if (m.role !== 'assistant' || !isPostPreview(preview)) return null;
  return isPostPreviewCommit(meta[COMMIT_META_KEY]) ? null : preview;
}

/**
 * Why a confirm card was closed without an answer:
 * - `used`: its preview was committed another way (a click, a typed "yes").
 * - `superseded`: a newer version of the post replaced its preview.
 */
export type QuestionClosedBy = 'used' | 'superseded';

/**
 * Close a message's open confirm card, atomically, so a card that rode on a
 * preview cannot ALSO fire once the preview has been used another way.
 */
export async function closeQuestion(
  store: PreviewStore,
  m: Msg,
  why: QuestionClosedBy,
) {
  const meta = metaOf(m);
  const question = meta.maestroQuestion as
    | { pendingAction?: unknown }
    | undefined;
  if (!question?.pendingAction || meta.maestroResolved) return;
  await store.claimMessageMetadataKey(m.id, 'maestroResolved', {
    approved: false,
    ...(why === 'superseded' ? { superseded: true } : { previewUsed: true }),
    at: new Date().toISOString(),
  });
}

async function claimOne(
  store: PreviewStore,
  m: Msg,
  action: PostCardAction,
  scheduledFor?: Date | null,
): Promise<PreviewClaim | null> {
  const commit: PostPreviewCommit = {
    action,
    at: new Date().toISOString(),
    ...(action === 'schedule' && scheduledFor
      ? { scheduledAt: scheduledFor.toISOString() }
      : {}),
  };
  const won = await store.claimMessageMetadataKey(
    m.id,
    COMMIT_META_KEY,
    commit as unknown as Record<string, unknown>,
  );
  if (!won) return null;
  await closeQuestion(store, m, 'used');
  return { previewId: m.id, commit };
}

/**
 * Claim the preview(s) a write is about to commit.
 *
 * - `ctx.commitPreview` (a click, or an approved card): exactly that preview,
 *   and only if it proposes THIS post — a card whose own preview was replaced
 *   by a different one in the same turn must not commit the other post.
 * - `mode: 'confirm'` (the model, after the user said yes in words): the
 *   newest open preview of this same post — for a schedule, at this same
 *   time. None → refused: a yes the user never saw a preview for is not one.
 * - `mode: 'direct'` (schedule with confirmation off and a stated time):
 *   writes without a preview, and closes every open preview of the same post
 *   so none of them can also fire.
 */
export async function claimForWrite(
  store: PreviewStore,
  ctx: ToolContext,
  proposal: ProposalShape,
  opts: {
    action: PostCardAction;
    mode: 'confirm' | 'direct';
    /** confirm-mode schedule: the preview must name this instant. */
    at?: Date | null;
  },
): Promise<ClaimResult> {
  const recent = ctx.conversationId
    ? await store.getRecentMessages(ctx.conversationId, PREVIEW_WINDOW)
    : [];

  if (ctx.commitPreview) {
    const m = recent.find((x) => x.id === ctx.commitPreview!.messageId);
    if (!m) return { ok: false, message: PREVIEW_GONE };
    const preview = metaOf(m)[PREVIEW_META_KEY];
    if (!isPostPreview(preview)) return { ok: false, message: PREVIEW_GONE };
    if (!sameProposal(preview.proposal, proposal)) {
      return { ok: false, message: NOT_THIS_PREVIEW };
    }
    const prior = metaOf(m)[COMMIT_META_KEY];
    if (isPostPreviewCommit(prior)) {
      return { ok: false, message: usedPreviewText(prior) };
    }
    const claim = await claimOne(store, m, ctx.commitPreview.action, opts.at);
    return claim
      ? { ok: true, claims: [claim] }
      : { ok: false, message: PREVIEW_ALREADY_USED };
  }

  const matching = [...recent].reverse().filter((m) => {
    const preview = openPreview(m);
    return preview !== null && sameProposal(preview.proposal, proposal);
  });

  if (opts.mode === 'direct') {
    const claims: PreviewClaim[] = [];
    for (const m of matching) {
      const claim = await claimOne(store, m, opts.action, opts.at);
      if (claim) claims.push(claim);
    }
    return { ok: true, claims };
  }

  for (const m of matching) {
    if (opts.at) {
      const stated = openPreview(m)?.proposal.scheduledAt;
      if (!stated || new Date(stated).getTime() !== opts.at.getTime()) {
        continue;
      }
    }
    const claim = await claimOne(store, m, opts.action, opts.at);
    if (claim) return { ok: true, claims: [claim] };
  }
  return { ok: false, message: NO_PREVIEW };
}

/**
 * A schedule of this same post at this same instant that this chat already
 * committed — written (`postId`), or possibly written (`unknown`). A direct
 * schedule has no preview of its own to claim, so without this a retried
 * call (the model trying again after "may have been saved") would make a
 * second post.
 */
export async function committedSchedule(
  store: PreviewStore,
  ctx: ToolContext,
  proposal: ProposalShape,
  at: Date,
): Promise<{ postId?: string; unknown?: true } | null> {
  if (!ctx.conversationId) return null;
  const recent = await store.getRecentMessages(
    ctx.conversationId,
    PREVIEW_WINDOW,
  );
  for (const m of [...recent].reverse()) {
    const meta = metaOf(m);
    const preview = meta[PREVIEW_META_KEY];
    const commit = meta[COMMIT_META_KEY];
    if (!isPostPreview(preview) || !isPostPreviewCommit(commit)) continue;
    if (commit.action !== 'schedule' || !commit.scheduledAt) continue;
    if (new Date(commit.scheduledAt).getTime() !== at.getTime()) continue;
    if (!sameProposal(preview.proposal, proposal)) continue;
    if (commit.postId) return { postId: commit.postId };
    if (commit.unknown) return { unknown: true };
  }
  return null;
}

/**
 * Record what the claimed previews became.
 *
 * - a post id: the write succeeded.
 * - 'release': refused BEFORE anything was written (a validation or service
 *   refusal) — the preview is open again, so the user can try another time.
 * - 'unknown': failed in a way that does not prove nothing was written. The
 *   claim is kept: a retry must not be able to make a second post.
 */
export async function settleClaims(
  store: PreviewStore,
  claims: PreviewClaim[],
  outcome: { postId: string } | 'release' | 'unknown',
): Promise<void> {
  for (const { previewId, commit } of claims) {
    const value =
      outcome === 'release'
        ? null
        : outcome === 'unknown'
          ? { ...commit, unknown: true as const }
          : { ...commit, postId: outcome.postId };
    await store.setMessageMetadataKey(
      previewId,
      COMMIT_META_KEY,
      value as Record<string, unknown> | null,
    );
  }
}

/**
 * Close the older open previews a newer one REVISES — "make it 6pm instead"
 * must not leave the 5pm card clickable beside it.
 *
 * A revision is a preview for at least one of the same channels. A preview
 * for other channels is a different post ("Instagram launch post", then
 * "LinkedIn hiring post") and stays open.
 */
export async function supersedeOlderPreviews(
  store: PreviewStore,
  conversationId: string,
  newestId: string,
): Promise<void> {
  const recent = await store.getRecentMessages(conversationId, PREVIEW_WINDOW);
  const newest = recent.find((m) => m.id === newestId);
  const latest = newest ? metaOf(newest)[PREVIEW_META_KEY] : null;
  if (!isPostPreview(latest)) return;
  const channels = new Set(latest.proposal.channelIds);
  for (const m of recent) {
    if (m.id === newestId) continue;
    const older = openPreview(m);
    if (!older) continue;
    if (!older.proposal.channelIds.some((id) => channels.has(id))) continue;
    const won = await store.claimMessageMetadataKey(m.id, COMMIT_META_KEY, {
      action: 'superseded',
      at: new Date().toISOString(),
      supersededBy: newestId,
    });
    if (won) await closeQuestion(store, m, 'superseded');
  }
}
