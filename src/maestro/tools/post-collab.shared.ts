import { Injectable } from '@nestjs/common';
import type { PostService } from '../../posts/services/post.service';
import type { UsersService } from '../../users/users.service';
import { DraftVersionsService } from '../../posts/composer/services/draft-versions.service';
import { DraftStoreService } from '../../posts/composer/services/draft-store.service';
import { DraftApprovalService } from '../../posts/composer/services/draft-approval.service';
import { ApprovalsListService } from '../../posts/composer/services/approvals-list.service';
import { PostCommentsService } from '../../post-comments/post-comments.service';
import { PlannerNotesService } from '../../planner/services/planner-notes.service';
import { displayNameOrNull } from '../../users/display-name';
import { chipLabel } from './post.tools';

/**
 * The services behind the team-work tools (versions, comments, planner
 * notes, approvals), injected as one so MaestroService gains one parameter,
 * not six. Each is the very service the REST route calls, so a Maestro
 * action has the same checks and side effects (notifications, realtime
 * events, history rows) as the button.
 */
@Injectable()
export class MaestroCollabServices {
  constructor(
    readonly versions: DraftVersionsService,
    readonly drafts: DraftStoreService,
    readonly approvals: DraftApprovalService,
    readonly approvalsList: ApprovalsListService,
    readonly comments: PostCommentsService,
    readonly notes: PlannerNotesService,
  ) {}
}

/** What the four factories close over. Narrowed so specs stub only what is used. */
export interface PostCollabDeps {
  versions: Pick<DraftVersionsService, 'list'>;
  drafts: Pick<DraftStoreService, 'restoreVersion'>;
  approvals: Pick<
    DraftApprovalService,
    'get' | 'setRequired' | 'approve' | 'reject'
  >;
  approvalsList: Pick<ApprovalsListService, 'list'>;
  comments: Pick<
    PostCommentsService,
    'list' | 'create' | 'setResolved' | 'remove'
  >;
  notes: Pick<
    PlannerNotesService,
    'list' | 'get' | 'create' | 'update' | 'remove'
  >;
  /** For confirm text: the post's caption and channels, workspace-scoped. */
  posts: Pick<PostService, 'getPost'>;
  /** For confirm text: the post author's name. */
  users: Pick<UsersService, 'findOne'>;
}

/**
 * A string argument, trimmed. Zod checks these on the way in, but a handler
 * is also reached from the approval path with stored arguments, so it never
 * stringifies whatever arrived (`String({})` is "[object Object]").
 */
export function strArg(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  return typeof v === 'string' ? v.trim() : '';
}

/** A required id argument, or a plain refusal the model can relay. */
export function requireId(
  args: Record<string, unknown>,
  key: string,
  what: string,
): string {
  const id = strArg(args, key);
  if (!id) throw new Error(`Give the ${what} id (${key}).`);
  return id;
}

/** The post as a confirm card names it: caption, author, channels. */
export interface PostFacts {
  caption: string;
  author: string;
  platforms: string[];
  /** The post's edit stamp (updated_at, ISO): what a card pins. */
  version: string;
}

/**
 * Read the post a card is about, from the database, scoped to the caller's
 * workspace: a post id from another workspace throws "Post not found" before
 * any card is shown.
 */
export async function postFacts(
  d: Pick<PostCollabDeps, 'posts' | 'users'>,
  workspaceId: string,
  postId: string,
): Promise<PostFacts> {
  const post = await d.posts.getPost(postId, workspaceId);
  const targets = Array.isArray(post.targets)
    ? (post.targets as { platform?: unknown }[])
    : [];
  const platforms = [
    ...new Set(
      targets
        .map((t) => (typeof t.platform === 'string' ? t.platform : ''))
        .filter(Boolean),
    ),
  ];
  let author = 'a teammate';
  if (post.createdById) {
    try {
      const u = await d.users.findOne(post.createdById);
      author =
        displayNameOrNull(u.name, u.email, 'a teammate') ?? 'a deleted user';
    } catch {
      // A missing account still lets the card name the post.
    }
  }
  return {
    caption: chipLabel(post),
    author,
    platforms,
    version: new Date(post.updatedAt).toISOString(),
  };
}

/** "Behind the scenes…" by Sara, going to instagram, linkedin */
export function describePost(f: PostFacts): string {
  const channels = f.platforms.length
    ? `, going to ${f.platforms.join(', ')}`
    : ', with no channels yet';
  return `"${f.caption}" by ${f.author}${channels}`;
}
