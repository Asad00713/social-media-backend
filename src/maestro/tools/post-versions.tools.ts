import { z } from 'zod';
import type { AgentToolDefinition } from '../maestro.types';
import type { ToolPolicy } from './tool-policy';
import { requireId, strArg, type PostCollabDeps } from './post-collab.shared';

/** How many versions one answer lists. The service keeps at most 50. */
const LIST_LIMIT = 20;

/** Reading the history: the same right as GET .../versions (posts:view). */
const LIST: ToolPolicy = { access: 'posts:view', risk: 'R0' };

/**
 * Restoring writes the old snapshot back as a NEW save, so the version it
 * replaced is itself kept in the history: reversible, no card. The same
 * right as POST .../versions/:id/restore (posts:draft).
 */
const RESTORE: ToolPolicy = { access: 'posts:draft', risk: 'R1' };

export const POST_VERSIONS_POLICY = { list: LIST, restore: RESTORE } as const;

function excerpt(text: string, n = 120): string {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** `post_versions`: the composer's version history — list and restore. */
export function createPostVersionTools(
  d: Pick<PostCollabDeps, 'versions' | 'drafts'>,
): AgentToolDefinition[] {
  return [
    {
      name: 'post_versions',
      description:
        "A post's saved versions (the composer's version history). action 'list' shows them newest first, with who saved each and what changed. action 'restore' writes one version back as a new save — only a draft can be restored, and the version it replaces stays in the history, so it can be undone by restoring again.",
      inputSchema: {
        action: z.enum(['list', 'restore']),
        postId: z.string().describe('The post (draft) id.'),
        versionId: z
          .string()
          .optional()
          .describe("restore only: the version id from action 'list'."),
      },
      policy: (args) =>
        args.action === 'restore'
          ? POST_VERSIONS_POLICY.restore
          : POST_VERSIONS_POLICY.list,
      handler: async (args, ctx) => {
        const postId = requireId(args, 'postId', 'post');

        if (strArg(args, 'action') === 'restore') {
          const versionId = requireId(args, 'versionId', 'version');
          await d.drafts.restoreVersion(
            ctx.workspaceId,
            postId,
            versionId,
            ctx.userId,
            ctx.role,
          );
          return {
            kind: 'post_versions' as const,
            ok: true,
            action: 'restored',
            postId,
            versionId,
            message:
              'Restored. The draft now holds that version; the one it replaced is still in the history.',
          };
        }

        const { postStatus, versions } = await d.versions.list(
          ctx.workspaceId,
          postId,
        );
        return {
          kind: 'post_versions' as const,
          ok: true,
          action: 'list',
          postId,
          postStatus,
          canRestore: postStatus === 'draft',
          total: versions.length,
          versions: versions.slice(0, LIST_LIMIT).map((v) => ({
            id: v.id,
            savedAt: v.createdAt,
            savedBy: v.author ? (v.author.name ?? 'Deleted user') : null,
            change: v.change,
            text: excerpt(v.text),
            mediaCount: v.mediaCount,
            channelCount: v.channelCount,
          })),
        };
      },
    },
  ];
}
