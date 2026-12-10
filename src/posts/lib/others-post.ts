import { ForbiddenException } from '@nestjs/common';
import type { CallerRole } from '../../workspace-members/caller-role';
import { roleCan } from '../../workspace-members/role-capabilities';
import { APPROVE_CAPABILITY } from './draft-approval';

/** 403 code: the post belongs to someone else and the caller cannot approve. */
export const NOT_YOUR_POST = 'NOT_YOUR_POST';

export type RemoveFromPlanAction = 'delete' | 'move_to_drafts';

/**
 * Deleting a post, or moving it back to drafts, when someone else made it is
 * an approver's call: `posts:approve`, an admin or the owner (QA #19,
 * decided 2026-12-10). A member may still edit, reschedule or duplicate any
 * post; their own posts they may also delete and unschedule.
 *
 * Internal callers (no role) and platform super admins are not gated. A post
 * whose author was deleted (`createdById` null) is nobody's own.
 */
export function assertMayRemoveFromPlan(
  post: { createdById: string | null | undefined },
  userId: string | undefined,
  role: CallerRole,
  action: RemoveFromPlanAction,
): void {
  if (role === undefined || role === 'SUPER_ADMIN') return;
  if (post.createdById && post.createdById === userId) return;
  if (roleCan(role, APPROVE_CAPABILITY)) return;
  throw new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    code: NOT_YOUR_POST,
    message:
      action === 'delete'
        ? 'Only an admin or the owner can delete a post someone else made.'
        : 'Only an admin or the owner can move a post someone else made back to drafts.',
  });
}

/** Whether `err` is assertMayRemoveFromPlan's refusal. */
export function isNotYourPost(err: unknown): boolean {
  if (!(err instanceof ForbiddenException)) return false;
  const body = err.getResponse() as { code?: unknown } | string;
  return typeof body === 'object' && body?.code === NOT_YOUR_POST;
}
