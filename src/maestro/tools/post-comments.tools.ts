import { z } from 'zod';
import { POST_COMMENT_MAX } from '../../drizzle/schema/post-comments.schema';
import type { PostCommentDto } from '../../post-comments/dto/post-comments.dto';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { ConfirmText, ToolPolicy } from './tool-policy';
import { requireId, strArg, type PostCollabDeps } from './post-collab.shared';

/**
 * The thread: the same right as GET .../comments (posts:view). These are the
 * TEAM's comments on a post, written inside the workspace — not the public
 * comments under a published post — so reading them does not taint the turn.
 */
const LIST: ToolPolicy = { access: 'posts:view', risk: 'R0', taints: false };

/** Commenting, resolving and reopening: posts:comment, as the REST routes. */
const WRITE: ToolPolicy = { access: 'posts:comment', risk: 'R1' };

type Comments = Pick<PostCollabDeps, 'comments'>;

function preview(text: string, n = 80): string {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** The comment, read from this workspace's post (a foreign id throws). */
async function findComment(
  d: Comments,
  ctx: ToolContext,
  postId: string,
  commentId: string,
): Promise<PostCommentDto> {
  const thread = await d.comments.list(
    ctx.workspaceId,
    postId,
    ctx.userId,
    ctx.role,
  );
  const comment = thread.find((c) => c.id === commentId);
  if (!comment) throw new Error('Comment not found on that post.');
  return comment;
}

/**
 * Deleting a comment cannot be undone: always a card, approved in the web
 * app. Only its author or an admin may (the service's own rule, which the
 * card checks first so it never offers what would be refused).
 */
function deletePolicy(d: Comments): ToolPolicy {
  return {
    access: 'posts:comment',
    risk: 'R2',
    alwaysConfirm: true,
    bridge: 'web-only',
    confirm: async (args, ctx): Promise<ConfirmText> => {
      const comment = await findComment(
        d,
        ctx,
        requireId(args, 'postId', 'post'),
        requireId(args, 'commentId', 'comment'),
      );
      if (!comment.canDelete) {
        throw new Error('Only its author or an admin can delete that comment.');
      }
      const by = comment.author?.name ?? 'a deleted user';
      return {
        summary: `Delete this comment by ${by}? This cannot be undone.\n\n"${preview(comment.body)}"`,
        yesLabel: 'Yes, delete',
      };
    },
  };
}

/** `post_comments`: the composer's team comment thread on a post. */
export function createPostCommentTools(d: Comments): AgentToolDefinition[] {
  const DELETE = deletePolicy(d);
  return [
    {
      name: 'post_comments',
      description:
        "The team's internal comments on a post (the composer's Comments thread — not public comments on a published post). action 'list' reads the thread oldest first; 'add' posts a comment as the user; 'resolve' / 'reopen' mark one done or open again; 'delete' removes one (its author or an admin only, after the user confirms).",
      inputSchema: {
        action: z.enum(['list', 'add', 'resolve', 'reopen', 'delete']),
        postId: z.string().describe('The post id.'),
        commentId: z
          .string()
          .optional()
          .describe('resolve / reopen / delete: the comment id.'),
        body: z
          .string()
          .max(POST_COMMENT_MAX)
          .optional()
          .describe('add only: the comment text.'),
      },
      policy: (args) => {
        switch (args.action) {
          case 'list':
            return LIST;
          case 'add':
          case 'resolve':
          case 'reopen':
            return WRITE;
          // Anything else, delete included, takes the strictest policy.
          default:
            return DELETE;
        }
      },
      handler: async (args, ctx) => {
        const action = strArg(args, 'action');
        const postId = requireId(args, 'postId', 'post');

        if (action === 'list') {
          const thread = await d.comments.list(
            ctx.workspaceId,
            postId,
            ctx.userId,
            ctx.role,
          );
          return {
            kind: 'post_comments' as const,
            ok: true,
            action: 'list',
            postId,
            total: thread.length,
            open: thread.filter((c) => !c.resolvedAt).length,
            comments: thread.map((c) => ({
              id: c.id,
              by: c.author ? (c.author.name ?? 'Deleted user') : null,
              body: c.body,
              at: c.createdAt,
              resolved: c.resolvedAt !== null,
              canDelete: c.canDelete,
            })),
          };
        }

        if (action === 'add') {
          const body = strArg(args, 'body');
          if (!body) throw new Error('Write the comment text (body).');
          if (body.length > POST_COMMENT_MAX) {
            throw new Error(
              `A comment can be at most ${POST_COMMENT_MAX} characters.`,
            );
          }
          const c = await d.comments.create(
            ctx.workspaceId,
            postId,
            ctx.userId,
            ctx.role,
            body,
          );
          return {
            kind: 'post_comments' as const,
            ok: true,
            action: 'added',
            postId,
            commentId: c.id,
          };
        }

        if (action === 'resolve' || action === 'reopen') {
          const commentId = requireId(args, 'commentId', 'comment');
          const c = await d.comments.setResolved(
            ctx.workspaceId,
            postId,
            commentId,
            ctx.userId,
            ctx.role,
            action === 'resolve',
          );
          return {
            kind: 'post_comments' as const,
            ok: true,
            action: action === 'resolve' ? 'resolved' : 'reopened',
            postId,
            commentId: c.id,
          };
        }

        if (action === 'delete') {
          const commentId = requireId(args, 'commentId', 'comment');
          // The service enforces "author or admin" again here: the role may
          // have changed since the card was shown.
          await d.comments.remove(
            ctx.workspaceId,
            postId,
            commentId,
            ctx.userId,
            ctx.role,
          );
          return {
            kind: 'post_comments' as const,
            ok: true,
            action: 'deleted',
            postId,
            commentId,
          };
        }

        throw new Error(`Unknown action "${action}".`);
      },
    },
  ];
}
