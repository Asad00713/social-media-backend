import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { DbType } from '../../../drizzle/db';
import { DRIZZLE } from '../../../drizzle/drizzle.module';
import { campaigns } from '../../../drizzle/schema/campaigns.schema';
import { socialMediaChannels } from '../../../drizzle/schema/channels.schema';
import {
  posts,
  postHistory,
  type MediaItem,
} from '../../../drizzle/schema/posts.schema';
import { users } from '../../../drizzle/schema/users.schema';
import { AppLinks } from '../../../email/links/app-links';
import { formatWhen } from '../../../email/links/format-when';
import { networkName } from '../../../email/render/components/post-card';
import { APPROVAL_NEEDED } from '../../../email/templates/publishing/approval-needed';
import {
  NOT_SCHEDULED,
  POST_APPROVED,
} from '../../../email/templates/publishing/post-approved';
import { NotificationEmitterService } from '../../../notifications/notification-emitter.service';
import { NotifyService } from '../../../notifications/notify.service';
import { RecipientsService } from '../../../notifications/recipients.service';
import { AnalyticsEventEmitter } from '../../../realtime/analytics-event-emitter.service';
import type { ApprovalChangedPayload } from '../../../realtime/types/analytics-events.types';
import { assertRoleCan } from '../../../workspace-members/workspace-role.guard';
import { roleCan } from '../../../workspace-members/role-capabilities';
import type { CallerRole } from '../../../workspace-members/caller-role';
import {
  ALLOW_SELF_APPROVAL,
  APPROVE_CAPABILITY,
  approvalRequiredByPolicy,
  approvalsOffRefusal,
  approvalState,
  clearRejection,
  contentFingerprint,
  newApprovalRequest,
  newRejection,
  readApproval,
  type ApprovalState,
  type DraftApproval,
} from '../../lib/draft-approval';
import { readyPreview } from '../../services/post-drafts.service';
import { ApprovalPolicyService } from './approval-policy.service';
import { ComposerSchedulingService } from './composer-scheduling.service';
import { livePosts } from '../../soft-delete/soft-delete';
import { displayNameOrNull } from '../../../users/display-name';

export interface ApprovalPerson {
  id: string;
  /** Null for a deleted account (the client shows "Deleted user"). */
  name: string | null;
}

/** GET/PUT/POST answer for one draft's approval. */
export interface DraftApprovalView {
  required: boolean;
  state: ApprovalState;
  requestedBy: ApprovalPerson | null;
  requestedAt: string | null;
  approvedBy: ApprovalPerson | null;
  approvedAt: string | null;
  /** Who sent it back, when and why. All null unless it is waiting for the author to resubmit. */
  rejectedBy: ApprovalPerson | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  /** The caller may approve it now. */
  canApprove: boolean;
  /** The caller may send it back with a reason. */
  canReject: boolean;
  /** The caller may switch the requirement off. */
  canTurnOff: boolean;
  /**
   * The caller may switch the requirement on: the draft's author or an
   * approver. The same rule setRequired enforces when it would write.
   */
  canRequest: boolean;
  /**
   * This call both granted the approval AND scheduled the draft, because it
   * carried a time. False on every other read, including a draft with no
   * time (which stays a draft) and a draft that was already approved.
   */
  scheduled: boolean;
}

type ApprovalRow = Pick<
  typeof posts.$inferSelect,
  | 'id'
  | 'status'
  | 'createdById'
  | 'content'
  | 'mediaItems'
  | 'platformContent'
  | 'targets'
  | 'metadata'
  | 'scheduledAt'
> & {
  /** updated_at in microseconds, exact: a JS Date would drop the micros. */
  versionMicros: string;
};

/** Exact edit stamp; compared as a number, never through a JS Date. */
const versionMicrosSql = sql<string>`(extract(epoch from ${posts.updatedAt}) * 1000000)::bigint::text`;

/** The picture an email can show: an image, or a video's thumbnail. */
function thumbnailOf(media: MediaItem[]): string | null {
  const first = media[0];
  if (!first) return null;
  const url = first.thumbnailUrl || (first.type === 'image' ? first.url : '');
  return /^https?:\/\//i.test(url) ? url : null;
}

/**
 * An ISO time as the milliseconds a job key carries. Null when unreadable: a
 * made-up stamp would give a retry a different key, so the send is skipped.
 */
function stampOf(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The post as an approval email shows it (the post's first channel). */
interface PostCardFacts {
  platform: string;
  platformName: string;
  handle: string;
  /** The scheduled time in the workspace's zone, or `Not scheduled yet`. */
  when: string;
  caption: string;
  thumbnailUrl: string | null;
  campaignName: string | null;
}

/**
 * Who may switch approval on for a draft: its author or an approver, but
 * never the owner. The owner is the last word on the workspace, so a request
 * from them would wait on nobody. One rule for the write (setRequired) and
 * for the view's `canRequest`, so the two cannot drift.
 */
const mayRequestApproval = (
  row: Pick<ApprovalRow, 'createdById'>,
  userId: string,
  role: CallerRole,
): boolean =>
  role !== 'OWNER' &&
  (row.createdById === userId || may(role, APPROVE_CAPABILITY));

/** A request the workspace policy wrote on the first save, not sent yet. */
const policyNotSentYet = (current: DraftApproval): boolean =>
  !!current.byPolicy && !current.notifiedAt && !current.approvedAt;

/**
 * Sent back and not approved since. Approving clears the rejection, but a
 * row written before it did can carry both: the grant wins.
 */
const sentBack = (current: DraftApproval): boolean =>
  !!current.rejectedAt && !current.approvedAt;

/**
 * Approved, then edited: the grant covers content the draft no longer has,
 * so the draft reads as pending again but nobody has been told.
 */
const grantIsStale = (current: DraftApproval, fingerprint: string): boolean =>
  !!current.approvedAt && current.approvedFingerprint !== fingerprint;

/**
 * Whether asking for approval now would tell the approvers anything: there
 * is no request yet, the policy's request was never sent, the draft was
 * sent back and this is the resubmission, or it was edited after approval.
 * Asking on a pending or approved draft changes nothing, so the view does
 * not offer it.
 */
const askingWouldWrite = (
  current: DraftApproval | null,
  fingerprint: string,
): boolean =>
  !current ||
  policyNotSentYet(current) ||
  sentBack(current) ||
  grantIsStale(current, fingerprint);

const may = (role: CallerRole, cap: typeof APPROVE_CAPABILITY): boolean =>
  role === 'SUPER_ADMIN' || (role !== undefined && roleCan(role, cap));

/**
 * The view under policy `none`: approvals do not exist in the workspace, so
 * every draft reads as not required and nobody is offered anything, whatever
 * the row still carries.
 */
const offView = (): DraftApprovalView => ({
  required: false,
  state: 'none',
  requestedBy: null,
  requestedAt: null,
  approvedBy: null,
  approvedAt: null,
  rejectedBy: null,
  rejectedAt: null,
  rejectionReason: null,
  canApprove: false,
  canReject: false,
  canTurnOff: false,
  canRequest: false,
  scheduled: false,
});

/**
 * "Needs approval" on a draft. The request and the grant live in
 * `posts.metadata.approval`; the guard that refuses to schedule or publish
 * without a matching grant is `assertApprovedFor` (lib/draft-approval.ts),
 * called by every path that sends a post out.
 */
@Injectable()
export class DraftApprovalService {
  private readonly logger = new Logger(DraftApprovalService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly notifications: NotificationEmitterService,
    private readonly notify: NotifyService,
    private readonly recipients: RecipientsService,
    private readonly links: AppLinks,
    // Not @Optional: the module must provide it. Optional in the type only so
    // a unit test that never touches the policy can leave it out.
    private readonly approvalPolicy?: ApprovalPolicyService,
    // Likewise: the module provides it, and approving a dated draft needs it.
    // A test that only checks the grant can leave it out.
    private readonly scheduling?: ComposerSchedulingService,
    // The workspace's live channel, so an open board, composer or planner
    // refreshes without a reload. Optional in the type for the same reason.
    private readonly realtime?: AnalyticsEventEmitter,
  ) {}

  /** A draft not saved to the server yet reads as "not required". */
  async get(
    workspaceId: string,
    postId: string,
    userId: string,
    role: CallerRole,
  ): Promise<DraftApprovalView> {
    const row = await this.findRow(workspaceId, postId);
    return this.view(workspaceId, row, userId, role);
  }

  /**
   * Tell the approvers about the request ComposerSchedulingService wrote
   * when a content edit sent a scheduled post back to drafts (QA #19). The
   * request is already on the row, written with the edit; this is the
   * notification "Send for approval" would send. Never throws: the edit has
   * happened, and a failed fan-out must not turn it into an error.
   */
  async notifySentBack(workspaceId: string, postId: string): Promise<void> {
    try {
      // Policy `none`: approvals do not exist, so there is nobody to tell.
      if (await this.approvalsAreOff(workspaceId)) return;
      const row = await this.findRow(workspaceId, postId);
      const request = row ? readApproval(row.metadata) : null;
      if (!row || row.status !== 'draft' || !request || request.approvedAt) {
        return;
      }
      // Not awaited, like every other request's fan-out.
      void this.notifyApprovers(
        workspaceId,
        row,
        request.requestedById,
        request.requestedAt,
      );
      // And live, like every other request, so open boards and planners
      // show it waiting without a reload.
      this.announce(workspaceId, postId, 'pending', request.requestedById);
    } catch (err) {
      this.logger.warn(
        `Could not tell the approvers about post ${postId}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Switch the requirement on (the draft's author or an approver) or off
   * (approvers only: otherwise the person waiting for approval could simply
   * turn it off and schedule). Turning it on again after it was on is a
   * no-op, except for a request the workspace approval policy wrote, which
   * tells the approvers the first time. A policy request cannot be switched
   * off while the policy still covers its author. Asking again after an
   * approver sent the draft back is a resubmission: the rejection is cleared
   * and the approvers are told again.
   */
  async setRequired(
    workspaceId: string,
    postId: string,
    userId: string,
    role: CallerRole,
    required: boolean,
  ): Promise<DraftApprovalView> {
    // Policy `none`: nobody asks. Switching it OFF is still let through
    // below, so an approver can clear a request a save wrote back just as
    // the policy changed, and nothing stays blocked.
    if (required && (await this.approvalsAreOff(workspaceId))) {
      throw approvalsOffRefusal();
    }
    const row = await this.findRow(workspaceId, postId);
    if (!row) {
      throw new NotFoundException('Save the draft before asking for approval');
    }
    if (row.status !== 'draft') {
      throw new BadRequestException('Only drafts can ask for approval');
    }
    const current = readApproval(row.metadata);

    if (required) {
      // Asking is not drafting: it is a request to the team's approvers, so
      // it comes from the draft's author or from an approver, not from any
      // member who can see the draft. Only a call that would write is gated:
      // when approval is already on and nothing would change, anyone who
      // reaches this route (posts:draft) gets the current view back.
      const fingerprint = contentFingerprint(row);
      const policyUnsent = !!current && policyNotSentYet(current);
      // A rejected draft is asked about again by its author. Without this the
      // "already on" no-op below would leave the stale reason on it for good.
      const resubmitting = !!current && sentBack(current);
      // An approved draft edited since goes back to the approvers: the old
      // grant covers content it no longer has.
      const reasking = !!current && grantIsStale(current, fingerprint);
      const wouldWrite = askingWouldWrite(current, fingerprint);
      if (wouldWrite && role === 'OWNER') {
        throw new ForbiddenException(
          "The owner's posts don't need approval, so the owner can't ask for it.",
        );
      }
      if (wouldWrite && !mayRequestApproval(row, userId, role)) {
        throw new ForbiddenException(
          'Only the author or an approver can ask for approval on this draft.',
        );
      }
      if (current && (resubmitting || reasking)) {
        const now = new Date().toISOString();
        const askedAgain: DraftApproval = {
          ...clearRejection(current),
          approvedById: null,
          approvedAt: null,
          approvedFingerprint: null,
          // A new request: a new time, so the approvers' email key differs
          // from the first request's and they hear about it again.
          requestedById: userId,
          requestedAt: now,
          // The approvers are told now, so a policy request is not "unsent".
          ...(current.byPolicy ? { notifiedAt: now } : {}),
        };
        const changed = await this.writeRequestAgain(
          workspaceId,
          postId,
          askedAgain,
          userId,
          // Only over the state we read: two clicks ask (and notify) once,
          // and a fresh grant that lands in between is not thrown away.
          resubmitting
            ? sql`${posts.metadata} -> 'approval' ->> 'rejectedAt' IS NOT NULL`
            : sql`${posts.metadata} -> 'approval' ->> 'approvedFingerprint' = ${current.approvedFingerprint}`,
        );
        if (changed) {
          // Not awaited, like the first request.
          void this.notifyApprovers(workspaceId, row, userId, now);
          this.announce(workspaceId, postId, 'pending', userId);
        }
        return this.view(
          workspaceId,
          await this.findRow(workspaceId, postId),
          userId,
          role,
        );
      }
      // A request the policy wrote silently on the first save: sending it
      // for approval tells the approvers, once. Not once it is approved
      // (an approver can approve before the author sends it).
      if (current && policyUnsent) {
        const stamped = await this.stampNotified(workspaceId, postId, userId);
        if (stamped) {
          // Not awaited, like below. The author is the requester.
          void this.notifyApprovers(
            workspaceId,
            row,
            current.requestedById,
            current.requestedAt,
          );
          this.announce(workspaceId, postId, 'pending', userId);
        }
        return this.view(
          workspaceId,
          await this.findRow(workspaceId, postId),
          userId,
          role,
        );
      }
      if (current) return this.view(workspaceId, row, userId, role);
      const request = newApprovalRequest(userId);
      const changed = await this.writeApproval(
        workspaceId,
        postId,
        request,
        'approval_requested',
        userId,
      );
      if (changed) {
        // Not awaited: a slow queue must never delay the request. The method
        // catches and logs its own failures.
        void this.notifyApprovers(
          workspaceId,
          row,
          userId,
          request.requestedAt,
        );
        this.announce(workspaceId, postId, 'pending', userId);
      }
    } else {
      if (!current) return this.view(workspaceId, row, userId, role);
      assertRoleCan(role, APPROVE_CAPABILITY);
      if (await this.policyHolds(workspaceId, current)) {
        throw approvalRequiredByPolicy(
          "The workspace approval policy covers this post's author, so its approval can't be switched off.",
        );
      }
      const cleared = await this.writeApproval(
        workspaceId,
        postId,
        null,
        'approval_cleared',
        userId,
      );
      if (cleared) this.announce(workspaceId, postId, 'none', userId);
    }
    return this.view(
      workspaceId,
      await this.findRow(workspaceId, postId),
      userId,
      role,
    );
  }

  /**
   * Grant the approval for the draft exactly as it is stored now. The write
   * is conditional on `updated_at`, so a save that lands between reading the
   * draft and approving it is not approved by accident.
   */
  async approve(
    workspaceId: string,
    postId: string,
    userId: string,
    role: CallerRole,
  ): Promise<DraftApprovalView> {
    assertRoleCan(role, APPROVE_CAPABILITY);
    if (await this.approvalsAreOff(workspaceId)) throw approvalsOffRefusal();
    const row = await this.findRow(workspaceId, postId);
    if (!row) throw new NotFoundException('Post not found');
    if (row.status !== 'draft') {
      throw new BadRequestException('Only drafts can be approved');
    }
    const current = readApproval(row.metadata);
    if (!current) {
      throw new BadRequestException('This draft is not waiting for approval');
    }
    const fingerprint = contentFingerprint(row);
    if (approvalState(current, fingerprint) === 'approved') {
      return this.view(workspaceId, row, userId, role);
    }
    if (!ALLOW_SELF_APPROVAL && current.requestedById === userId) {
      throw new ForbiddenException(
        'You asked for this approval, so someone else has to give it',
      );
    }

    const granted: DraftApproval = {
      // Approving answers a sent-back draft too: the reason is settled.
      ...clearRejection(current),
      approvedById: userId,
      approvedAt: new Date().toISOString(),
      approvedFingerprint: fingerprint,
    };
    const changed = await this.db.transaction(async (tx) => {
      const rows = await tx
        .update(posts)
        .set({
          metadata: sql`coalesce(${posts.metadata}, '{}'::jsonb) || jsonb_build_object('approval', ${JSON.stringify(granted)}::jsonb)`,
        })
        .where(
          and(
            eq(posts.id, postId),
            eq(posts.workspaceId, workspaceId),
            eq(posts.status, 'draft'),
            sql`(extract(epoch from ${posts.updatedAt}) * 1000000)::bigint = ${row.versionMicros}::bigint`,
            // Still carrying the request. Switching the policy to `none`
            // clears it without touching updated_at, so the edit stamp
            // alone would let an answer read before the switch write the
            // key back.
            sql`${posts.metadata} ? 'approval'`,
          ),
        )
        .returning({ id: posts.id });
      if (rows.length > 0) {
        await tx.insert(postHistory).values({
          postId,
          action: 'approved',
          previousStatus: 'draft',
          newStatus: 'draft',
          performedById: userId,
        });
      }
      return rows.length > 0;
    });
    if (!changed) {
      throw new ConflictException(
        'The draft changed while you were approving it. Open it again to see the latest version.',
      );
    }
    // Not awaited, like notifyApprovers.
    void this.notifyRequester(
      workspaceId,
      row,
      userId,
      current.requestedById,
      granted.approvedAt ?? '',
    );

    // A draft that already carries a time is scheduled by the approval, the
    // way Buffer's "Schedule Post" does it. One with no time stays a draft:
    // picking a time for the author would be inventing one.
    //
    // After the grant, never before: scheduling first would queue a post
    // that nothing had approved. And through scheduleApproved rather than
    // schedule(), because schedule() is a full upsert driven by a DTO we do
    // not have — see the comment on that method.
    //
    // A refusal here is NOT swallowed. The grant stands (the draft really is
    // approved, and rolling that back would discard a decision a person
    // made), but the approver has to learn their post is not in the queue,
    // so the refusal reaches them. scheduleApproved writes nothing before
    // any of its own refusals, so the draft is left approved and unscheduled
    // rather than half-scheduled.
    let scheduled = false;
    try {
      if (row.scheduledAt && this.scheduling) {
        await this.scheduling.scheduleApproved(workspaceId, userId, postId);
        scheduled = true;
      }
    } finally {
      // The grant stands even when scheduling is refused, so the board
      // hears about it either way, and whether it reached the queue.
      this.announce(workspaceId, postId, 'approved', userId, scheduled);
    }

    return this.view(
      workspaceId,
      await this.findRow(workspaceId, postId),
      userId,
      role,
      scheduled,
    );
  }

  /**
   * Send the draft back to its author with a reason. The request stays (the
   * draft is still awaiting approval) and any grant is withdrawn. Same
   * compare-and-set on `updated_at` as approve: a save that lands while the
   * approver is typing the reason is not judged on content they never saw.
   */
  async reject(
    workspaceId: string,
    postId: string,
    userId: string,
    role: CallerRole,
    reason: string,
  ): Promise<DraftApprovalView> {
    assertRoleCan(role, APPROVE_CAPABILITY);
    if (await this.approvalsAreOff(workspaceId)) throw approvalsOffRefusal();
    const row = await this.findRow(workspaceId, postId);
    if (!row) throw new NotFoundException('Post not found');
    if (row.status !== 'draft') {
      throw new BadRequestException('Only drafts can be sent back');
    }
    const current = readApproval(row.metadata);
    if (!current) {
      throw new BadRequestException('This draft is not waiting for approval');
    }
    if (!ALLOW_SELF_APPROVAL && current.requestedById === userId) {
      throw new ForbiddenException(
        'You asked for this approval, so someone else has to answer it',
      );
    }
    // Already sent back and not resubmitted: the author has one reason to act
    // on, and a second click must not ring their bell twice.
    if (current.rejectedAt) return this.view(workspaceId, row, userId, role);

    const rejected = newRejection(current, userId, reason);
    const changed = await this.db.transaction(async (tx) => {
      const rows = await tx
        .update(posts)
        .set({
          metadata: sql`coalesce(${posts.metadata}, '{}'::jsonb) || jsonb_build_object('approval', ${JSON.stringify(rejected)}::jsonb)`,
        })
        .where(
          and(
            eq(posts.id, postId),
            eq(posts.workspaceId, workspaceId),
            eq(posts.status, 'draft'),
            sql`(extract(epoch from ${posts.updatedAt}) * 1000000)::bigint = ${row.versionMicros}::bigint`,
            // Still carrying the request. Switching the policy to `none`
            // clears it without touching updated_at, so the edit stamp
            // alone would let an answer read before the switch write the
            // key back.
            sql`${posts.metadata} ? 'approval'`,
          ),
        )
        .returning({ id: posts.id });
      if (rows.length > 0) {
        await tx.insert(postHistory).values({
          postId,
          action: 'rejected',
          previousStatus: 'draft',
          newStatus: 'draft',
          performedById: userId,
        });
      }
      return rows.length > 0;
    });
    if (!changed) {
      throw new ConflictException(
        'The draft changed while you were reviewing it. Open it again to see the latest version.',
      );
    }
    // Not awaited, like approve's notification.
    void this.notifyRequesterOfRejection(
      workspaceId,
      row,
      userId,
      current.requestedById,
      reason,
    );
    this.announce(workspaceId, postId, 'rejected', userId);
    return this.view(
      workspaceId,
      await this.findRow(workspaceId, postId),
      userId,
      role,
    );
  }

  // ---------------------------------------------------------------------------

  /**
   * Tell the workspace's open boards, composers and planners that one
   * draft's approval moved. Never throws: the write already happened, and a
   * dead socket must not turn it into an error for the person who made it.
   */
  private announce(
    workspaceId: string,
    postId: string,
    state: ApprovalChangedPayload['state'],
    actorId: string,
    scheduled = false,
  ): void {
    try {
      this.realtime?.emit(workspaceId, 'approval.changed', {
        workspaceId,
        postId,
        state,
        scheduled,
        actorId,
        at: new Date().toISOString(),
      });
    } catch (err) {
      this.logger.warn(
        `Could not announce the approval change on ${postId}: ${(err as Error).message}`,
      );
    }
  }

  private async findRow(
    workspaceId: string,
    postId: string,
  ): Promise<ApprovalRow | null> {
    const [row] = await this.db
      .select({
        id: posts.id,
        status: posts.status,
        createdById: posts.createdById,
        content: posts.content,
        mediaItems: posts.mediaItems,
        platformContent: posts.platformContent,
        targets: posts.targets,
        metadata: posts.metadata,
        scheduledAt: posts.scheduledAt,
        versionMicros: versionMicrosSql,
      })
      .from(posts)
      .where(
        and(
          eq(posts.id, postId),
          eq(posts.workspaceId, workspaceId),
          livePosts(),
        ),
      );
    return row ?? null;
  }

  /**
   * Sets (or removes, for null) `metadata.approval` and records history in
   * one transaction. Never touches `updated_at`: asking for approval is not
   * an edit, and `approve` uses `updated_at` to spot real edits.
   */
  private async writeApproval(
    workspaceId: string,
    postId: string,
    approval: DraftApproval | null,
    action: 'approval_requested' | 'approval_cleared',
    userId: string,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .update(posts)
        .set({
          metadata: approval
            ? sql`coalesce(${posts.metadata}, '{}'::jsonb) || jsonb_build_object('approval', ${JSON.stringify(approval)}::jsonb)`
            : sql`coalesce(${posts.metadata}, '{}'::jsonb) - 'approval'`,
        })
        .where(
          and(
            eq(posts.id, postId),
            eq(posts.workspaceId, workspaceId),
            eq(posts.status, 'draft'),
            approval
              ? sql`NOT (coalesce(${posts.metadata}, '{}'::jsonb) ? 'approval')`
              : sql`coalesce(${posts.metadata}, '{}'::jsonb) ? 'approval'`,
          ),
        )
        .returning({ id: posts.id });
      if (rows.length > 0) {
        await tx.insert(postHistory).values({
          postId,
          action,
          previousStatus: 'draft',
          newStatus: 'draft',
          performedById: userId,
        });
      }
      return rows.length > 0;
    });
  }

  /**
   * Replaces a request that was sent back, or whose grant an edit voided,
   * with a fresh one, and records it. `guard` pins the state the caller read
   * (the rejection, or the stale grant's fingerprint), so two clicks ask (and
   * notify) once. Like writeApproval, never touches `updated_at`.
   *
   * Guarded by that state, not by a `versionMicros` compare-and-set like
   * approve/reject. That is deliberate, not an oversight: the write only
   * resets the request, never touches content, so it cannot approve or reject
   * anything unseen. An approve that lands between our read and this write
   * clears the rejection or replaces the fingerprint, so the guard misses and
   * the new grant stands.
   */
  private async writeRequestAgain(
    workspaceId: string,
    postId: string,
    approval: DraftApproval,
    userId: string,
    guard: SQL,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .update(posts)
        .set({
          metadata: sql`coalesce(${posts.metadata}, '{}'::jsonb) || jsonb_build_object('approval', ${JSON.stringify(approval)}::jsonb)`,
        })
        .where(
          and(
            eq(posts.id, postId),
            eq(posts.workspaceId, workspaceId),
            eq(posts.status, 'draft'),
            guard,
          ),
        )
        .returning({ id: posts.id });
      if (rows.length > 0) {
        await tx.insert(postHistory).values({
          postId,
          action: 'approval_requested',
          previousStatus: 'draft',
          newStatus: 'draft',
          performedById: userId,
        });
      }
      return rows.length > 0;
    });
  }

  /**
   * Policy `none`: approvals do not exist in the workspace. False when the
   * policy service is not wired (a unit test that never touches it).
   */
  private async approvalsAreOff(workspaceId: string): Promise<boolean> {
    return (await this.approvalPolicy?.isOff(workspaceId)) ?? false;
  }

  /**
   * A request the approval policy wrote stays on while the policy still
   * covers its author: an approver could otherwise switch it off and the
   * author schedule straight away.
   */
  private async policyHolds(
    workspaceId: string,
    approval: DraftApproval | null,
  ): Promise<boolean> {
    if (!approval?.byPolicy) return false;
    return (
      (await this.approvalPolicy?.coversAuthor(
        workspaceId,
        approval.requestedById,
      )) ?? false
    );
  }

  /**
   * Stamps `notifiedAt` on a policy request that has none and is not yet
   * approved, and records the request in history. Conditional, so two clicks
   * tell the approvers once.
   * Like writeApproval, never touches `updated_at`.
   */
  private async stampNotified(
    workspaceId: string,
    postId: string,
    userId: string,
  ): Promise<boolean> {
    const now = new Date().toISOString();
    return this.db.transaction(async (tx) => {
      const rows = await tx
        .update(posts)
        .set({
          metadata: sql`jsonb_set(${posts.metadata}, '{approval,notifiedAt}', to_jsonb(${now}::text))`,
        })
        .where(
          and(
            eq(posts.id, postId),
            eq(posts.workspaceId, workspaceId),
            eq(posts.status, 'draft'),
            sql`${posts.metadata} -> 'approval' ->> 'byPolicy' = 'true'`,
            sql`NOT (${posts.metadata} -> 'approval' ? 'notifiedAt')`,
            sql`${posts.metadata} -> 'approval' ->> 'approvedAt' IS NULL`,
          ),
        )
        .returning({ id: posts.id });
      if (rows.length > 0) {
        await tx.insert(postHistory).values({
          postId,
          action: 'approval_requested',
          previousStatus: 'draft',
          newStatus: 'draft',
          performedById: userId,
        });
      }
      return rows.length > 0;
    });
  }

  private async view(
    workspaceId: string,
    row: ApprovalRow | null,
    userId: string,
    role: CallerRole,
    /** Only approve() passes true, and only when it scheduled the draft. */
    scheduled = false,
  ): Promise<DraftApprovalView> {
    if (await this.approvalsAreOff(workspaceId)) return offView();
    const approval = row ? readApproval(row.metadata) : null;
    const canTurnOff =
      may(role, APPROVE_CAPABILITY) &&
      !(await this.policyHolds(workspaceId, approval));
    if (!row || !approval) {
      return {
        required: false,
        state: 'none',
        requestedBy: null,
        requestedAt: null,
        approvedBy: null,
        approvedAt: null,
        rejectedBy: null,
        rejectedAt: null,
        rejectionReason: null,
        canApprove: false,
        canReject: false,
        canTurnOff,
        // Nothing saved yet: whoever saves it is its author (and the owner
        // never asks).
        canRequest: row
          ? mayRequestApproval(row, userId, role)
          : role !== 'OWNER',
        scheduled,
      };
    }
    const fingerprint = contentFingerprint(row);
    const state = approvalState(approval, fingerprint);
    // A grant and a rejection never show together: approving clears the
    // other, and a rejection withdraws the grant.
    const showRejection = !!approval.rejectedAt && state !== 'approved';
    const people = await this.people([
      approval.requestedById,
      ...(state === 'approved' && approval.approvedById
        ? [approval.approvedById]
        : []),
      ...(showRejection && approval.rejectedById
        ? [approval.rejectedById]
        : []),
    ]);
    return {
      required: true,
      state,
      requestedBy: people.get(approval.requestedById) ?? null,
      requestedAt: approval.requestedAt || null,
      approvedBy:
        state === 'approved' && approval.approvedById
          ? (people.get(approval.approvedById) ?? null)
          : null,
      approvedAt: state === 'approved' ? approval.approvedAt : null,
      rejectedBy:
        showRejection && approval.rejectedById
          ? (people.get(approval.rejectedById) ?? null)
          : null,
      rejectedAt: showRejection ? approval.rejectedAt : null,
      rejectionReason: showRejection ? approval.rejectionReason : null,
      canApprove:
        state === 'pending' &&
        row.status === 'draft' &&
        may(role, APPROVE_CAPABILITY) &&
        (ALLOW_SELF_APPROVAL || approval.requestedById !== userId),
      // Once sent back there is nothing more to say until the author
      // resubmits; the same self-answer rule as approving.
      canReject:
        state === 'pending' &&
        row.status === 'draft' &&
        !approval.rejectedAt &&
        may(role, APPROVE_CAPABILITY) &&
        (ALLOW_SELF_APPROVAL || approval.requestedById !== userId),
      canTurnOff,
      canRequest:
        mayRequestApproval(row, userId, role) &&
        askingWouldWrite(approval, fingerprint),
      scheduled,
    };
  }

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

  /**
   * The post as the emails show it: first channel's network and handle, the
   * time in the workspace's zone, the caption, a picture and the campaign.
   * Every lookup that can miss falls back to something readable.
   */
  private async postCard(
    workspaceId: string,
    row: ApprovalRow,
    timezone: string,
  ): Promise<PostCardFacts> {
    const target = (row.targets ?? [])[0];
    const platform = target?.platform ?? '';
    const platformName = platform ? networkName(platform) : 'your channel';
    const [handle, campaignName] = await Promise.all([
      this.handleOf(workspaceId, target?.channelId, platformName),
      this.campaignNameOf(workspaceId, row.metadata?.campaignId),
    ]);
    return {
      platform,
      platformName,
      handle,
      when: row.scheduledAt
        ? formatWhen(row.scheduledAt, timezone)
        : NOT_SCHEDULED,
      caption: row.content ?? '',
      thumbnailUrl: thumbnailOf(row.mediaItems ?? []),
      campaignName,
    };
  }

  /** '@username' when the channel has one, else its account name. */
  private async handleOf(
    workspaceId: string,
    channelId: string | number | undefined,
    fallback: string,
  ): Promise<string> {
    const id = parseInt(String(channelId), 10);
    if (!Number.isFinite(id)) return fallback;
    const [channel] = await this.db
      .select({
        username: socialMediaChannels.username,
        accountName: socialMediaChannels.accountName,
      })
      .from(socialMediaChannels)
      .where(
        and(
          eq(socialMediaChannels.id, id),
          eq(socialMediaChannels.workspaceId, workspaceId),
        ),
      );
    if (!channel) return fallback;
    return channel.username
      ? `@${channel.username.replace(/^@/, '')}`
      : channel.accountName;
  }

  /** The campaign's name, or null when the post has none or it is gone. */
  private async campaignNameOf(
    workspaceId: string,
    campaignId: unknown,
  ): Promise<string | null> {
    if (typeof campaignId !== 'string' || !UUID_RE.test(campaignId)) {
      return null;
    }
    const [campaign] = await this.db
      .select({ name: campaigns.name })
      .from(campaigns)
      .where(
        and(
          eq(campaigns.id, campaignId),
          eq(campaigns.workspaceId, workspaceId),
        ),
      );
    return campaign?.name ?? null;
  }

  /**
   * C3 and the bell, to everyone who can approve except the requester. Best
   * effort: a notification failure never undoes the request. Whether each
   * person is still a member is checked again when the email is sent.
   */
  private async notifyApprovers(
    workspaceId: string,
    row: ApprovalRow,
    actorId: string,
    requestedAt: string,
  ): Promise<void> {
    try {
      const stamp = stampOf(requestedAt);
      const approvers = (await this.recipients.admins(workspaceId)).filter(
        (r) => ALLOW_SELF_APPROVAL || r.id !== actorId,
      );
      if (approvers.length === 0) return;
      const ws = await this.recipients.workspace(workspaceId);
      if (!ws) return;
      if (stamp === null) {
        this.logger.warn(
          `approval request time of post ${row.id} is unreadable: emails skipped`,
        );
      }
      const [requester, card] = await Promise.all([
        this.recipients.user(actorId),
        this.postCard(workspaceId, row, ws.timezone),
      ]);
      const requesterName = requester
        ? this.recipients.displayName(requester)
        : 'A teammate';
      const preview = readyPreview(row.content);
      // One key per request: sending it for approval again after an edit is a
      // new request (new timestamp), a queue retry of the same one is not.
      await Promise.all(
        approvers.map((approver) =>
          this.notify.notify({
            userId: approver.id,
            workspaceId,
            event: 'approval_request',
            bell: () =>
              this.notifications.approvalRequested(approver.id, {
                workspaceId,
                postId: row.id,
                requestedByName: requesterName,
                preview,
              }),
            email:
              stamp === null
                ? undefined
                : {
                    template: APPROVAL_NEEDED,
                    to: approver.email,
                    props: {
                      requesterName,
                      platform: card.platform,
                      platformName: card.platformName,
                      handle: card.handle,
                      when: card.when,
                      caption: card.caption,
                      thumbnailUrl: card.thumbnailUrl,
                      campaignName: card.campaignName,
                      goesOut: card.when,
                      reviewUrl: this.links.planner(workspaceId, row.id),
                      workspaceName: ws.name,
                    },
                    idempotencyKey: `approval-requested.${row.id}.${stamp}.${approver.id}`,
                  },
          }),
        ),
      );
    } catch (err) {
      this.logger.warn(
        `approval fan-out for post ${row.id} failed: ${(err as Error).message}`,
      );
    }
  }

  /** C4 and the bell, to whoever asked for the approval. Never throws. */
  private async notifyRequester(
    workspaceId: string,
    row: ApprovalRow,
    approverId: string,
    requesterId: string,
    approvedAt: string,
  ): Promise<void> {
    if (requesterId === approverId) return;
    try {
      const stamp = stampOf(approvedAt);
      const ws = await this.recipients.workspace(workspaceId);
      if (!ws) return;
      if (stamp === null) {
        this.logger.warn(
          `approval time of post ${row.id} is unreadable: email skipped`,
        );
      }
      const [approver, card] = await Promise.all([
        this.recipients.user(approverId),
        this.postCard(workspaceId, row, ws.timezone),
      ]);
      const approverName = approver
        ? this.recipients.displayName(approver)
        : 'A teammate';
      await this.notify.notify({
        userId: requesterId,
        workspaceId,
        event: 'post_approved',
        bell: () =>
          this.notifications.draftApproved(requesterId, {
            workspaceId,
            postId: row.id,
            approvedByName: approverName,
            preview: readyPreview(row.content),
          }),
        email:
          stamp === null
            ? undefined
            : {
                template: POST_APPROVED,
                props: {
                  approverName,
                  platform: card.platform,
                  platformName: card.platformName,
                  handle: card.handle,
                  when: card.when,
                  caption: card.caption,
                  thumbnailUrl: card.thumbnailUrl,
                  goesOutSentence: row.scheduledAt
                    ? `It goes out on ${card.platformName} ${card.when}. Nothing else to do.`
                    : "It's ready to schedule.",
                  plannerUrl: this.links.planner(workspaceId, row.id),
                },
                idempotencyKey: `post-approved.${row.id}.${stamp}`,
              },
      });
    } catch (err) {
      this.logger.warn(
        `draft_approved notification for post ${row.id} failed: ${(err as Error).message}`,
      );
    }
  }

  /**
   * The bell, to whoever asked for the approval. No email: there is no
   * designed rejection template yet. Mandatory (no preference event): it is
   * the one outcome the author has to act on. Never throws.
   */
  private async notifyRequesterOfRejection(
    workspaceId: string,
    row: ApprovalRow,
    rejecterId: string,
    requesterId: string,
    reason: string,
  ): Promise<void> {
    if (requesterId === rejecterId) return;
    try {
      const rejecter = await this.recipients.user(rejecterId);
      const rejectedByName = rejecter
        ? this.recipients.displayName(rejecter)
        : 'A teammate';
      await this.notify.notify({
        userId: requesterId,
        workspaceId,
        // Null = mandatory: a sent-back draft is blocking and needs the
        // author to act, so no preference may swallow it. In particular not
        // "Post approved", which people reasonably turn off as good news.
        event: null,
        bell: () =>
          this.notifications.draftRejected(requesterId, {
            workspaceId,
            postId: row.id,
            rejectedByName,
            reason,
            preview: readyPreview(row.content),
          }),
      });
    } catch (err) {
      this.logger.warn(
        `draft_rejected notification for post ${row.id} failed: ${(err as Error).message}`,
      );
    }
  }
}
