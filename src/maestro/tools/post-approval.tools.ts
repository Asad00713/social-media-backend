import { z } from 'zod';
import { REJECTION_REASON_MAX } from '../../posts/composer/dto/reject-approval.dto';
import type {
  ApprovalListItem,
  ApprovalsList,
} from '../../posts/composer/services/approvals-list.service';
import type { DraftApprovalView } from '../../posts/composer/services/draft-approval.service';
import type { AgentToolDefinition } from '../maestro.types';
import type { ConfirmText, ToolPolicy } from './tool-policy';
import { REFERENCE_USAGE_HINT, withReferences } from './references';
import {
  describePost,
  postFacts,
  requireId,
  strArg,
  type PostCollabDeps,
} from './post-collab.shared';

/** The server-only argument carrying the draft version a card showed. */
const POST_VERSION = 'postVersion';

/** Said when the draft was edited between the card and the click. */
export const POST_CHANGED =
  'This post changed after you saw the card — ask me again to see the latest version.';

/**
 * Refuse a released decision unless the draft is still the version its card
 * showed. A missing pin is refused too: every card this tool raises carries
 * one, so a release without it did not come from such a card.
 */
async function assertUnchanged(
  d: Pick<Approvals, 'posts'>,
  workspaceId: string,
  postId: string,
  args: Record<string, unknown>,
): Promise<void> {
  const pinned = strArg(args, POST_VERSION);
  const post = await d.posts.getPost(postId, workspaceId);
  if (!pinned || new Date(post.updatedAt).toISOString() !== pinned) {
    throw new Error(POST_CHANGED);
  }
}

/** The approvals board: GET .../approvals needs posts:draft. */
const LIST: ToolPolicy = { access: 'posts:draft', risk: 'R0' };

/** One draft's approval state: GET .../drafts/:id/approval needs posts:view. */
const STATUS: ToolPolicy = { access: 'posts:view', risk: 'R0' };

/**
 * Asking for approval, or switching it off: PUT .../approval needs
 * posts:draft. Both are undone by the other, so no card. The service adds
 * its own rules (only the author or an approver asks; only an approver
 * switches it off; the owner never asks), exactly as for the button.
 */
const REQUEST: ToolPolicy = { access: 'posts:draft', risk: 'R1' };

type Approvals = Pick<
  PostCollabDeps,
  'approvals' | 'approvalsList' | 'posts' | 'users'
>;

/** The reason a draft is sent back with, checked as RejectApprovalDto does. */
export function reasonArg(args: Record<string, unknown>): string {
  const reason = strArg(args, 'reason');
  if (!reason) {
    throw new Error(
      'Sending a draft back needs a reason for its author. Ask the user what should change.',
    );
  }
  if (reason.length > REJECTION_REASON_MAX) {
    throw new Error(
      `The reason can be at most ${REJECTION_REASON_MAX} characters.`,
    );
  }
  return reason;
}

/**
 * Approving and sending back answer someone else's request and notify them:
 * always a card, released in the web app only. The card names the post from
 * the database — never from the model's words — and pins the version the
 * user saw (`postVersion`), so an edit before the click is not approved.
 */
function decisionPolicy(
  d: Approvals,
  decision: 'approve' | 'reject',
): ToolPolicy {
  return {
    access: 'posts:approve',
    risk: 'R2',
    alwaysConfirm: true,
    bridge: 'web-only',
    pinKeys: [POST_VERSION],
    confirm: async (args, ctx): Promise<ConfirmText> => {
      const postId = requireId(args, 'postId', 'post');
      // Before the lookup, so a missing reason is refused with no card.
      const reason = decision === 'reject' ? reasonArg(args) : '';
      const facts = await postFacts(d, ctx.workspaceId, postId);
      const post = describePost(facts);
      const pin = { [POST_VERSION]: facts.version };
      return decision === 'approve'
        ? {
            summary: `Approve the draft ${post}? Its author is told, and if it has a time it is scheduled.`,
            yesLabel: 'Yes, approve',
            pin,
          }
        : {
            summary: `Send the draft ${post} back to its author with this reason?\n\n"${reason}"`,
            yesLabel: 'Yes, send back',
            pin,
          };
    },
  };
}

function boardItem(item: ApprovalListItem) {
  return {
    postId: item.postId,
    preview: item.preview,
    author: item.author.name ?? 'Deleted user',
    requestedAt: item.requestedAt,
    scheduledAt: item.scheduledAt,
    state: item.state,
    ...(item.stale ? { editedSinceApproval: true } : {}),
    ...(item.rejectionReason
      ? {
          sentBackBy: item.rejectedBy?.name ?? null,
          rejectionReason: item.rejectionReason,
        }
      : {}),
    ...(item.approvedBy ? { approvedBy: item.approvedBy.name } : {}),
    canApprove: item.canApprove,
  };
}

function boardRefs(list: ApprovalsList) {
  return [...list.awaiting, ...list.rejected, ...list.approved].map((i) => ({
    kind: 'draft' as const,
    id: i.postId,
    label: i.preview,
    status: i.state === 'pending' ? 'needs approval' : i.state,
  }));
}

function statusView(postId: string, v: DraftApprovalView) {
  return {
    postId,
    required: v.required,
    state: v.state,
    requestedBy: v.requestedBy?.name ?? null,
    approvedBy: v.approvedBy?.name ?? null,
    rejectionReason: v.rejectionReason,
    canApprove: v.canApprove,
    canReject: v.canReject,
    canRequest: v.canRequest,
    canTurnOff: v.canTurnOff,
  };
}

/** `post_approval`: the "Needs approval" flow on drafts. */
export function createPostApprovalTools(d: Approvals): AgentToolDefinition[] {
  const APPROVE = decisionPolicy(d, 'approve');
  const REJECT = decisionPolicy(d, 'reject');
  return [
    {
      name: 'post_approval',
      description:
        "Draft approvals (\"Needs approval\"). action 'list' shows the approvals board: drafts awaiting approval, sent back, and approved (an approver sees all, anyone else their own). 'status' shows one draft's approval. 'request' asks the approvers to approve a draft (its author or an approver; never the owner). 'withdraw' switches Needs approval off (approvers only). 'approve' grants it, and schedules the draft if it already has a time. 'reject' sends it back to its author and REQUIRES a reason. approve and reject always ask the user to confirm in the web app." +
        REFERENCE_USAGE_HINT,
      inputSchema: {
        action: z.enum([
          'list',
          'status',
          'request',
          'withdraw',
          'approve',
          'reject',
        ]),
        postId: z
          .string()
          .optional()
          .describe('Every action but list: the draft id.'),
        reason: z
          .string()
          .max(REJECTION_REASON_MAX)
          .optional()
          .describe('reject only: what the author should change.'),
        // In the schema so the approval path's parse keeps it.
        [POST_VERSION]: z
          .string()
          .optional()
          .describe('Set by the server — do not pass.'),
      },
      policy: (args) => {
        switch (args.action) {
          case 'list':
            return LIST;
          case 'status':
            return STATUS;
          case 'request':
          case 'withdraw':
            return REQUEST;
          case 'reject':
            return REJECT;
          // Anything unknown takes the strictest policy.
          default:
            return APPROVE;
        }
      },
      handler: async (args, ctx) => {
        const action = strArg(args, 'action');

        if (action === 'list') {
          const list = await d.approvalsList.list(
            ctx.workspaceId,
            ctx.userId,
            ctx.role,
          );
          return withReferences(
            {
              kind: 'post_approval' as const,
              ok: true,
              action: 'list',
              scope: list.scope,
              approvalsOff: list.approvalsOff,
              awaiting: list.awaiting.map(boardItem),
              sentBack: list.rejected.map(boardItem),
              approved: list.approved.map(boardItem),
            },
            boardRefs(list),
          );
        }

        const postId = requireId(args, 'postId', 'post');
        const { workspaceId, userId, role } = ctx;
        let view: DraftApprovalView;
        switch (action) {
          case 'status':
            view = await d.approvals.get(workspaceId, postId, userId, role);
            break;
          case 'request':
          case 'withdraw':
            view = await d.approvals.setRequired(
              workspaceId,
              postId,
              userId,
              role,
              action === 'request',
            );
            break;
          case 'approve':
            await assertUnchanged(d, workspaceId, postId, args);
            view = await d.approvals.approve(workspaceId, postId, userId, role);
            break;
          case 'reject': {
            const reason = reasonArg(args);
            await assertUnchanged(d, workspaceId, postId, args);
            view = await d.approvals.reject(
              workspaceId,
              postId,
              userId,
              role,
              reason,
            );
            break;
          }
          default:
            throw new Error(`Unknown action "${action}".`);
        }
        return {
          kind: 'post_approval' as const,
          ok: true,
          action,
          ...(action === 'approve' ? { scheduled: view.scheduled } : {}),
          approval: statusView(postId, view),
        };
      },
    },
  ];
}
