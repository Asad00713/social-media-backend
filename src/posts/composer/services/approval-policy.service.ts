import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type { DbType } from '../../../drizzle/db';
import { DRIZZLE } from '../../../drizzle/drizzle.module';
import {
  workspace,
  type ApprovalPolicy,
} from '../../../drizzle/schema/workspace.schema';
import type { WorkspaceRole } from '../../../workspace-members/role-capabilities';
import { WorkspaceRoleService } from '../../../workspace-members/workspace-role.service';
import { liveWorkspaces } from '../../soft-delete/soft-delete';
import {
  activationNeedsApproverMessage,
  approvalRequiredByPolicy,
  effectiveMetadata,
  readApproval,
} from '../../lib/draft-approval';

/**
 * Whether the workspace approval policy (`workspace.approval_policy`, 0093)
 * covers someone holding this role: `members` covers MEMBER and GUEST,
 * `everyone` covers ADMIN, MEMBER and GUEST, `none` nobody. The OWNER is
 * never covered (controller ruling: a workspace always keeps someone who can
 * publish without asking), nor are a platform super admin and a non-member.
 */
export function policyCovers(
  policy: ApprovalPolicy,
  role: WorkspaceRole | 'SUPER_ADMIN' | null,
): boolean {
  if (role === null || role === 'SUPER_ADMIN' || role === 'OWNER') {
    return false;
  }
  switch (policy) {
    case 'everyone':
      return true;
    case 'members':
      return role === 'MEMBER' || role === 'GUEST';
    default:
      return false;
  }
}

/**
 * The workspace's approval policy, or null for a workspace that is gone. One
 * primary-key read; the single place the column is read for a decision, so
 * the board, the per-draft view and the send-time guards cannot disagree.
 */
export async function readApprovalPolicy(
  db: Pick<DbType, 'select'>,
  workspaceId: string,
): Promise<ApprovalPolicy | null> {
  const [ws] = await db
    .select({ approvalPolicy: workspace.approvalPolicy })
    .from(workspace)
    .where(and(eq(workspace.id, workspaceId), liveWorkspaces()))
    .limit(1);
  return ws?.approvalPolicy ?? null;
}

/**
 * Policy `none` ("None" in Planable): approvals do not exist in the
 * workspace, for anyone. Nobody can ask, approve or send back; the board is
 * empty; switching to it clears every request (clearWorkspaceApprovals). A
 * workspace that is gone is not "off": every caller has been refused by the
 * route guard before this is asked.
 */
export function approvalsOffUnder(policy: ApprovalPolicy | null): boolean {
  return policy === 'none';
}

/** The policy one author sends under: one read serves every check of a send. */
export interface AuthorPolicy {
  /** The workspace policy; null for a workspace that is gone. */
  policy: ApprovalPolicy | null;
  /** The policy covers this author (see policyCovers). */
  covers: boolean;
}

/** No policy service wired (a unit test): nothing is covered or switched off. */
export const NO_AUTHOR_POLICY: AuthorPolicy = { policy: null, covers: false };

/**
 * The author's policy, read at most once and only when first asked for. A
 * send asks for it only when it needs it - the policy covers a new post, or
 * the stored row carries approval data - so a send with neither costs no
 * read at all.
 */
export function lazyAuthorPolicy(
  service: ApprovalPolicyService | undefined,
  workspaceId: string,
  userId: string,
): () => Promise<AuthorPolicy> {
  let read: Promise<AuthorPolicy> | undefined;
  return () =>
    (read ??= service
      ? service.forAuthor(workspaceId, userId)
      : Promise.resolve(NO_AUTHOR_POLICY));
}

/**
 * A stored row's metadata as the approval rules read it (effectiveMetadata:
 * inert under `none`). Asks for the policy only when the row carries
 * approval data, so a row without any costs no read.
 */
export async function storedApprovalMetadata<T>(
  authorPolicy: () => Promise<AuthorPolicy>,
  metadata: T,
): Promise<T> {
  if (readApproval(metadata) === null) return metadata;
  return effectiveMetadata((await authorPolicy()).policy, metadata);
}

/**
 * Reads the workspace approval policy for a post's author. Used when a draft
 * is first saved (a covered author's draft starts out needing approval), by
 * the approval view (an approver cannot switch a policy request off while the
 * policy still covers its author), by every path that schedules or publishes
 * a post (a covered author's post with no approval request is refused) and by
 * the campaign, evergreen and drip activation paths (a covered person cannot
 * set posts going out at all: those posts have no per-post approval).
 *
 * The file lives under composer/ for history; PostsModule provides and
 * exports it, so PostService, the composer and the campaign modules share it.
 */
@Injectable()
export class ApprovalPolicyService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly roles: WorkspaceRoleService,
  ) {}

  async coversAuthor(workspaceId: string, userId: string): Promise<boolean> {
    return (await this.forAuthor(workspaceId, userId)).covers;
  }

  /**
   * The policy and whether it covers this author, in one policy read (plus
   * the author's role, only when the policy is on). The send paths read
   * this once: `covers` decides whether a post must carry a request, and
   * `policy` whether the approval data it carries counts at all (under
   * `none` it is inert - see effectiveMetadata).
   */
  async forAuthor(workspaceId: string, userId: string): Promise<AuthorPolicy> {
    const policy = await readApprovalPolicy(this.db, workspaceId);
    if (!policy || policy === 'none') return { policy, covers: false };
    const role = await this.roles.getRole(workspaceId, userId);
    return { policy, covers: policyCovers(policy, role) };
  }

  /** The workspace has approvals switched off (policy `none`). */
  async isOff(workspaceId: string): Promise<boolean> {
    return approvalsOffUnder(await readApprovalPolicy(this.db, workspaceId));
  }

  /** The policy that covers this person, or null when none does. */
  private async coveringPolicy(
    workspaceId: string,
    userId: string,
  ): Promise<Exclude<ApprovalPolicy, 'none'> | null> {
    const { policy, covers } = await this.forAuthor(workspaceId, userId);
    return covers && policy && policy !== 'none' ? policy : null;
  }

  /**
   * Refuses (403 `APPROVAL_REQUIRED_BY_POLICY`) a covered person's campaign,
   * evergreen or drip activation. Call before the first write.
   */
  async assertMayActivate(workspaceId: string, userId: string): Promise<void> {
    const policy = await this.coveringPolicy(workspaceId, userId);
    if (policy) {
      throw approvalRequiredByPolicy(activationNeedsApproverMessage(policy));
    }
  }
}
