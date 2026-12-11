import { and, eq, sql } from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import { posts, postHistory } from '../../drizzle/schema/posts.schema';
import { livePosts } from '../soft-delete/soft-delete';

/**
 * History rows per INSERT. Six values a row keeps a batch far under the
 * 65,535 parameters Postgres allows in one statement.
 */
const HISTORY_BATCH = 1_000;

/**
 * Removes `metadata.approval` from every live post of a workspace that
 * carries one, and records an `approval_cleared` history row for each, by
 * `actorId`. Answers how many posts it cleared.
 *
 * Run when the workspace approval policy is switched to `none` ("None" in
 * Planable: approvals do not exist), in the same transaction as the policy
 * write, so the switch and the clearing commit or roll back together.
 *
 * Every status, not just drafts: a pending request blocks a draft from being
 * scheduled, a request on a scheduled post would send a later edit back for
 * approval, and a published post's request decides whether its repeating
 * series' next post is held as a draft. With the key gone, the send-time
 * guards (`assertApprovedFor`) have nothing to refuse.
 *
 * Never touches `updated_at`: clearing a request is not an edit, and
 * `approve()` uses `updated_at` to spot real edits. Announces nothing live:
 * there may be hundreds, and the settings page refetches after the save.
 */
export async function clearWorkspaceApprovals(
  db: Pick<DbType, 'update' | 'insert'>,
  workspaceId: string,
  actorId: string | null,
): Promise<number> {
  const cleared = await db
    .update(posts)
    .set({ metadata: sql`${posts.metadata} - 'approval'` })
    .where(
      and(
        eq(posts.workspaceId, workspaceId),
        livePosts(),
        sql`${posts.metadata} ? 'approval'`,
      ),
    )
    .returning({ id: posts.id, status: posts.status });

  for (let i = 0; i < cleared.length; i += HISTORY_BATCH) {
    await db.insert(postHistory).values(
      cleared.slice(i, i + HISTORY_BATCH).map((post) => ({
        postId: post.id,
        action: 'approval_cleared',
        // The post stays where it was; only its approval request went.
        previousStatus: post.status,
        newStatus: post.status,
        performedById: actorId,
        details: { reason: 'approvals_turned_off' },
      })),
    );
  }
  return cleared.length;
}
