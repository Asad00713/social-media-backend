import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import type { DbType } from '../../../drizzle/db';
import { DRIZZLE } from '../../../drizzle/drizzle.module';
import { posts } from '../../../drizzle/schema/posts.schema';
import { users } from '../../../drizzle/schema/users.schema';
import { displayNameOrNull } from '../../../users/display-name';
import type { CallerRole } from '../../../workspace-members/caller-role';
import { roleCan } from '../../../workspace-members/role-capabilities';
import { assertRoleCan } from '../../../workspace-members/workspace-role.guard';
import {
  ALLOW_SELF_APPROVAL,
  APPROVE_CAPABILITY,
  approvalState,
  contentFingerprint,
  readApproval,
  type ApprovalState,
  type DraftApproval,
} from '../../lib/draft-approval';
import { readyPreview } from '../../services/post-drafts.service';
import { livePosts } from '../../soft-delete/soft-delete';
import {
  approvalsOffUnder,
  readApprovalPolicy,
} from './approval-policy.service';
import type { ApprovalPerson } from './draft-approval.service';

/**
 * Who reads the board: anyone who drafts. What they see depends on whether
 * they can approve (see `ApprovalsScope`).
 */
const BOARD_CAPABILITY = 'posts:draft' as const;

/**
 * The confirm dialog's count is read by whoever can change the policy: the
 * same capability PATCH /workspace/:id (which writes `approvalPolicy`) needs.
 */
const POLICY_CAPABILITY = 'workspace:manage' as const;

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
  /**
   * Who sent it back ("Sent back by X"); null unless it sits in `rejected`,
   * the same rule as `rejectedAt`.
   */
  rejectedBy: ApprovalPerson | null;
  /** The caller may grant it: an approver, and not their own request. */
  canApprove: boolean;
  /**
   * It was approved and then edited, so the grant no longer covers the
   * content. It needs approving again, which is why it sits in `awaiting`
   * rather than `approved` despite carrying an `approvedAt`.
   */
  stale: boolean;
}

/**
 * `all`: the caller can approve, and sees every request in the workspace.
 * `mine`: the caller cannot, and sees only the drafts they asked about or
 * wrote (Buffer's "Pending Approval" tab), in the same three buckets.
 */
export type ApprovalsScope = 'all' | 'mine';

export interface ApprovalsList {
  scope: ApprovalsScope;
  /**
   * The workspace policy is `none`: approvals do not exist here, for anyone,
   * and the three buckets are empty.
   */
  approvalsOff: boolean;
  /** Requested and unanswered, plus the grants an edit has voided. */
  awaiting: ApprovalListItem[];
  /** Sent back with a reason, waiting on the author. */
  rejected: ApprovalListItem[];
  /** Granted, and the grant still covers the content. */
  approved: ApprovalListItem[];
}

/** The columns the board reads: enough to fingerprint the content. */
type RequestRow = Pick<
  typeof posts.$inferSelect,
  | 'id'
  | 'createdById'
  | 'content'
  | 'mediaItems'
  | 'platformContent'
  | 'targets'
  | 'metadata'
  | 'scheduledAt'
>;

/** Where one request sits on the board, and the facts that put it there. */
interface Placement {
  approval: DraftApproval;
  state: ApprovalState;
  bucket: keyof Pick<ApprovalsList, 'awaiting' | 'rejected' | 'approved'>;
  showRejection: boolean;
  stale: boolean;
}

/**
 * The one rule for which bucket a request belongs in, shared by the board
 * and the confirm dialog's count so the two can never disagree. Null when
 * the row's `approval` is not a usable request.
 */
function place(row: RequestRow): Placement | null {
  const approval = readApproval(row.metadata);
  if (!approval) return null;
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
  const bucket = showRejection
    ? 'rejected'
    : state === 'approved'
      ? 'approved'
      : 'awaiting';
  return { approval, state, bucket, showRejection, stale };
}

const canApproveAs = (role: CallerRole): boolean =>
  role === 'SUPER_ADMIN' ||
  (role !== undefined && roleCan(role, APPROVE_CAPABILITY));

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

  /**
   * The board, for anyone who drafts. An approver (`posts:approve`) gets every
   * request in the workspace (`scope: 'all'`); anyone else gets the drafts
   * they asked about or wrote (`scope: 'mine'`), never with Approve offered.
   * Under policy `none` the buckets are empty for everyone and
   * `approvalsOff` is true.
   */
  async list(
    workspaceId: string,
    userId: string,
    role: CallerRole,
  ): Promise<ApprovalsList> {
    assertRoleCan(role, BOARD_CAPABILITY);
    const isApprover = canApproveAs(role);
    const scope: ApprovalsScope = isApprover ? 'all' : 'mine';

    const list: ApprovalsList = {
      scope,
      approvalsOff: false,
      awaiting: [],
      rejected: [],
      approved: [],
    };
    // Off: nothing to read. A request left behind (one a save wrote back
    // just as the policy changed) is not shown either: approvals do not
    // exist here, so there is nothing anyone could do with it.
    if (approvalsOffUnder(await readApprovalPolicy(this.db, workspaceId))) {
      return { ...list, approvalsOff: true };
    }

    const rows = await this.requestRows(
      workspaceId,
      scope === 'mine' ? userId : null,
    );
    if (rows.length === 0) return list;

    // Authors, approvers and whoever sent a draft back, in one read. A
    // voided grant's approver (or a settled rejection's rejecter) is looked
    // up too; the board just does not show them.
    const people = await this.people(
      rows.flatMap((r) => {
        const approval = readApproval(r.metadata);
        return [
          r.createdById,
          ...(approval?.approvedById ? [approval.approvedById] : []),
          ...(approval?.rejectedById ? [approval.rejectedById] : []),
        ];
      }),
    );

    for (const row of rows) {
      const placement = place(row);
      if (!placement) continue;
      const { approval, state, bucket, showRejection, stale } = placement;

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
        rejectedBy:
          showRejection && approval.rejectedById
            ? (people.get(approval.rejectedById) ?? {
                id: approval.rejectedById,
                name: null,
              })
            : null,
        // Only an approver is ever offered it: on a member's own tab a draft
        // an admin asked about for them passes the self-approval rule.
        canApprove:
          isApprover &&
          state === 'pending' &&
          !showRejection &&
          (ALLOW_SELF_APPROVAL || approval.requestedById !== userId),
        stale,
      };

      list[bucket].push(item);
    }

    return list;
  }

  /**
   * How many drafts are waiting on the approval rules now: awaiting (stale
   * grants included) plus sent back - the board's first two buckets, by the
   * same rule. The "Approvals off" confirm dialog says how many it releases.
   * Read whatever the policy is: it is asked before the switch.
   */
  async pendingCount(
    workspaceId: string,
    role: CallerRole,
  ): Promise<{ pending: number }> {
    assertRoleCan(role, POLICY_CAPABILITY);
    const rows = await this.requestRows(workspaceId, null);
    let pending = 0;
    for (const row of rows) {
      const placement = place(row);
      if (placement && placement.bucket !== 'approved') pending += 1;
    }
    return { pending };
  }

  /**
   * The workspace's live drafts that carry an `approval` key, newest edit
   * first. With `onlyFor`, just the ones that person wrote OR asked about:
   * filtered in SQL, so a member's tab never reads the whole workspace.
   */
  private async requestRows(
    workspaceId: string,
    onlyFor: string | null,
  ): Promise<RequestRow[]> {
    return this.db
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
          // JS, because `readApproval` is what decides whether the value is
          // a usable request.
          sql`${posts.metadata} ? 'approval'`,
          onlyFor === null
            ? undefined
            : or(
                eq(posts.createdById, onlyFor),
                sql`${posts.metadata} -> 'approval' ->> 'requestedById' = ${onlyFor}`,
              ),
        ),
      )
      .orderBy(desc(posts.updatedAt));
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
