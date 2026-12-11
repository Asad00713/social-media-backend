import { and, eq, sql } from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import { posts, postHistory } from '../../drizzle/schema/posts.schema';
import { livePosts } from '../soft-delete/soft-delete';
import { placeApproval } from './draft-approval';

/**
 * History rows per INSERT. Six values a row keeps a batch far under the
 * 65,535 parameters Postgres allows in one statement.
 */
const HISTORY_BATCH = 1_000;

/**
 * Run when the workspace approval policy is switched to `none` ("None" in
 * Planable: approvals do not exist), in the same transaction as the policy
 * write, so the switch and the clearing commit or roll back together.
 *
 * 1. Reads the live drafts that carry a request, locked (FOR UPDATE), and
 *    picks those waiting on the approval rules: awaiting (stale grants
 *    included) or sent back - the `placeApproval` buckets GET
 *    .../approvals/pending-count counts, so the number the save reports is
 *    the number the confirm dialog promised. The lock means an approve or
 *    reject cannot land between that count and the clear.
 * 2. Removes `metadata.approval` from EVERY live post of the workspace that
 *    carries one, whatever its status: a request on a scheduled post would
 *    send a later edit back for approval, and one on a published post
 *    decides whether its repeating series' next post is held as a draft.
 *    (The send paths already treat the key as inert under `none`, see
 *    effectiveMetadata; this removes it for good.)
 * 3. Records an `approval_cleared` history row, by `actorId`, for each draft
 *    from step 1 only - not for every published post that once carried a
 *    request.
 *
 * Answers how many drafts step 1 found waiting.
 *
 * Never touches `updated_at`: clearing a request is not an edit, and
 * `approve()` uses `updated_at` to spot real edits (its claim also requires
 * the key, so an answer read before this runs cannot write it back).
 * Announces nothing per post: the settings page refetches after the save.
 */
/**
 * Why a workspace's requests were cleared: approvals switched off, or
 * switched back on from `none` (leftovers start clean rather than coming
 * back to life).
 */
export type ApprovalClearReason =
  | 'approvals_turned_off'
  | 'approvals_turned_on';

export async function clearWorkspaceApprovals(
  db: Pick<DbType, 'select' | 'update' | 'insert'>,
  workspaceId: string,
  actorId: string | null,
  reason: ApprovalClearReason = 'approvals_turned_off',
): Promise<number> {
  const carryingRequest = and(
    eq(posts.workspaceId, workspaceId),
    livePosts(),
    sql`${posts.metadata} ? 'approval'`,
  );

  const drafts = await db
    .select({
      id: posts.id,
      content: posts.content,
      mediaItems: posts.mediaItems,
      platformContent: posts.platformContent,
      targets: posts.targets,
      metadata: posts.metadata,
    })
    .from(posts)
    .where(and(carryingRequest, eq(posts.status, 'draft')))
    .for('update');
  const waiting = drafts.filter((draft) => {
    const placement = placeApproval(draft);
    return placement !== null && placement.bucket !== 'approved';
  });

  await db
    .update(posts)
    .set({ metadata: sql`${posts.metadata} - 'approval'` })
    .where(carryingRequest);

  for (let i = 0; i < waiting.length; i += HISTORY_BATCH) {
    await db.insert(postHistory).values(
      waiting.slice(i, i + HISTORY_BATCH).map((draft) => ({
        postId: draft.id,
        action: 'approval_cleared',
        // The draft stays a draft; only its approval request went.
        previousStatus: 'draft',
        newStatus: 'draft',
        performedById: actorId,
        details: { reason },
      })),
    );
  }
  return waiting.length;
}
