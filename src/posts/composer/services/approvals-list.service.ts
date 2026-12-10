import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { DbType } from '../../../drizzle/db';
import { DRIZZLE } from '../../../drizzle/drizzle.module';
import { posts } from '../../../drizzle/schema/posts.schema';
import { users } from '../../../drizzle/schema/users.schema';
import { displayNameOrNull } from '../../../users/display-name';
import type { CallerRole } from '../../../workspace-members/caller-role';
import { assertRoleCan } from '../../../workspace-members/workspace-role.guard';
import {
  ALLOW_SELF_APPROVAL,
  APPROVE_CAPABILITY,
  approvalState,
  contentFingerprint,
  readApproval,
  type ApprovalState,
} from '../../lib/draft-approval';
import { readyPreview } from '../../services/post-drafts.service';
import { livePosts } from '../../soft-delete/soft-delete';
import type { ApprovalPerson } from './draft-approval.service';

/** One draft on the approvals board. */
export interface ApprovalListItem {
  postId: string;
  /** The caption as a notification line shows it; never empty. */
  preview: string;
  author: ApprovalPerson;
  requestedAt: string | null;
  scheduledAt: string | null;
  state: ApprovalState;
  rejectedAt: string | null;
  rejectionReason: string | null;
  /** Who granted it; null unless the grant still covers the content. */
  approvedBy: ApprovalPerson | null;
  approvedAt: string | null;
  /** The caller may grant it: an approver, and not their own request. */
  canApprove: boolean;
  /**
   * It was approved and then edited, so the grant no longer covers the
   * content. It needs approving again, which is why it sits in `awaiting`
   * rather than `approved` despite carrying an `approvedAt`.
   */
  stale: boolean;
}

export interface ApprovalsList {
  /** Requested and unanswered, plus the grants an edit has voided. */
  awaiting: ApprovalListItem[];
  /** Sent back with a reason, waiting on the author. */
  rejected: ApprovalListItem[];
  /** Granted, and the grant still covers the content. */
  approved: ApprovalListItem[];
}

/**
 * Every draft in one workspace that carries an approval request, bucketed
 * for the approvals board.
 *
 * This reads the same `posts.metadata.approval` that `DraftApprovalService`
 * writes, through the same `readApproval`/`contentFingerprint`/
 * `approvalState` helpers, so the board can never disagree with the single
 * draft's own approval panel about whether something is approved.
 *
 * It is a separate service because it is the only approval path that reads
 * across the workspace rather than one row by id: a different query, a
 * different capability check, and nothing to share with the per-draft
 * service but those pure helpers.
 */
@Injectable()
export class ApprovalsListService {
  constructor(@Inject(DRIZZLE) private readonly db: DbType) {}

  async list(
    workspaceId: string,
    userId: string,
    role: CallerRole,
  ): Promise<ApprovalsList> {
    assertRoleCan(role, APPROVE_CAPABILITY);

    const rows = await this.db
      .select({
        id: posts.id,
        createdById: posts.createdById,
        content: posts.content,
        mediaItems: posts.mediaItems,
        platformContent: posts.platformContent,
        targets: posts.targets,
        metadata: posts.metadata,
        scheduledAt: posts.scheduledAt,
      })
      .from(posts)
      .where(
        and(
          eq(posts.workspaceId, workspaceId),
          eq(posts.status, 'draft'),
          livePosts(),
          // Only rows that carry the key at all. The JSON is still read in
          // JS below, because `readApproval` is what decides whether the
          // value is a usable request.
          sql`${posts.metadata} ? 'approval'`,
        ),
      )
      .orderBy(desc(posts.updatedAt));

    const list: ApprovalsList = { awaiting: [], rejected: [], approved: [] };
    if (rows.length === 0) return list;

    // Authors and approvers in one read. A voided grant's approver is
    // looked up too; the board just does not show them.
    const people = await this.people(
      rows.flatMap((r) => {
        const approverId = readApproval(r.metadata)?.approvedById;
        return approverId ? [r.createdById, approverId] : [r.createdById];
      }),
    );

    for (const row of rows) {
      const approval = readApproval(row.metadata);
      if (!approval) continue;

      const state = approvalState(approval, contentFingerprint(row));
      // An approval that was granted and then edited reads as `pending`,
      // because the fingerprint no longer matches. Keeping the grant's own
      // stamp is what separates "never approved" from "approved, then
      // edited" — the board says so, and both need an approver.
      const stale = state === 'pending' && !!approval.approvedAt;
      // A grant and a rejection never show together: approving clears the
      // rejection, and a rejection withdraws the grant. The state decides
      // which one is live, the same way the per-draft view does.
      const showRejection = !!approval.rejectedAt && state !== 'approved';

      const item: ApprovalListItem = {
        postId: row.id,
        preview: readyPreview(row.content),
        author: people.get(row.createdById) ?? {
          id: row.createdById,
          name: null,
        },
        requestedAt: approval.requestedAt || null,
        scheduledAt: row.scheduledAt ? row.scheduledAt.toISOString() : null,
        state,
        rejectedAt: showRejection ? approval.rejectedAt : null,
        rejectionReason: showRejection ? approval.rejectionReason : null,
        approvedBy:
          state === 'approved' && approval.approvedById
            ? (people.get(approval.approvedById) ?? {
                id: approval.approvedById,
                name: null,
              })
            : null,
        approvedAt: state === 'approved' ? approval.approvedAt : null,
        canApprove:
          state === 'pending' &&
          !showRejection &&
          (ALLOW_SELF_APPROVAL || approval.requestedById !== userId),
        stale,
      };

      if (showRejection) list.rejected.push(item);
      else if (state === 'approved') list.approved.push(item);
      else list.awaiting.push(item);
    }

    return list;
  }

  /** Author and approver names, with a deleted account resolving to a null name. */
  private async people(ids: string[]): Promise<Map<string, ApprovalPerson>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const rows = await this.db
      .select({ id: users.id, name: users.name, email: users.email })
      .from(users)
      .where(inArray(users.id, unique));
    return new Map(
      rows.map((r) => [
        r.id,
        { id: r.id, name: displayNameOrNull(r.name, r.email) },
      ]),
    );
  }
}
