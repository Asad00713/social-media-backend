/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call -- test doubles are loosely typed */
import { NotFoundException } from '@nestjs/common';

jest.mock('../../drizzle/db', () => {
  const mkChain = (rows: unknown[]): any =>
    new Proxy(function () {}, {
      get: (_t, prop) =>
        prop === 'then'
          ? (resolve: (v: unknown) => void) => resolve(rows)
          : () => mkChain(rows),
    });
  const db: Record<string, unknown> = {
    insert: () => mkChain([{ id: 'p-new', status: 'draft' }]),
    select: () => mkChain([{ id: 'p1', status: 'draft' }]),
    update: () => mkChain([{ id: 'p1', status: 'draft' }]),
    delete: () => mkChain([]),
    execute: () => mkChain([]),
  };
  // createPost writes the post and its history in one transaction (#248).
  db.transaction = (fn: (tx: unknown) => unknown) => fn(db);
  return { db };
});

import { PostService } from '../../posts/services/post.service';
import {
  roleCan,
  type Capability,
} from '../../workspace-members/role-capabilities';
import { createPostTools } from './post.tools';

const CTX = { userId: 'u1', workspaceId: 'ws1' };

/** A real PostService over mocked IO. */
function realPostService(
  existing: Record<string, unknown>,
  policyCovers = false,
) {
  const noop = async () => undefined;
  const svc = new PostService(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    { emit: jest.fn() } as any,
    { syncPost: noop, loadPostLinks: async () => [] } as any,
    {} as any,
    { enforceQueueLimit: noop } as any,
    { send: jest.fn() } as any, // PostReminderService
    { onPublishOutcome: jest.fn(async () => undefined) } as any, // PublishFailureNotifier
    {} as any, // StrandedPostSweeperService (main, #234)
    // ApprovalPolicyService: a policy that is on.
    {
      forAuthor: jest.fn(() =>
        Promise.resolve({ policy: 'members', covers: policyCovers }),
      ),
    } as any,
  );
  jest.spyOn(svc, 'getPost').mockResolvedValue(existing as any);
  jest.spyOn(svc as any, 'validateChannels').mockResolvedValue([]);
  jest.spyOn(svc as any, 'recordHistory').mockResolvedValue(undefined);
  jest.spyOn(svc as any, 'schedulePublishJob').mockResolvedValue('job');
  jest.spyOn(svc as any, 'cancelScheduledJob').mockResolvedValue(undefined);
  jest.spyOn(svc as any, 'syncCalendarForPost').mockReturnValue(undefined);
  return svc;
}

function build(
  role: 'GUEST' | 'MEMBER' | 'ADMIN' | 'none',
  existing: Record<string, unknown> = {
    id: 'p1',
    status: 'draft',
    createdById: 'u1',
    jobId: null,
    targets: [],
  },
  policyCovers = false,
) {
  const posts = realPostService(existing, policyCovers);
  // The mocked db returns bare rows; give the result the shape the tool reads
  // AFTER the real service has run.
  const realCreate = posts.createPost.bind(posts);
  jest.spyOn(posts, 'createPost').mockImplementation(
    async (...a) =>
      ({
        ...(await realCreate(...a)),
        targets: [],
      }) as any,
  );
  const access = {
    assertCan: jest.fn(async (_w: string, _u: string, cap: string) => {
      if (role === 'none') throw new NotFoundException('Not found');
      // The real rule: WorkspaceAccessService throws NotFound for a role that
      // lacks the capability, so the mock answers from the real role map.
      if (!roleCan(role, cap as Capability)) {
        throw new NotFoundException('Not found');
      }
      return role;
    }),
  };
  const channels = {
    getChannelById: jest.fn().mockRejectedValue(new Error('no channel')),
  };
  const tools = createPostTools(posts, channels as any, access as any);
  const tool = (name: string) => tools.find((t) => t.name === name)!;
  return { posts, access, tool };
}

const FUTURE = '2030-01-01T10:00:00Z';

const REFUSAL = 'does not allow';

describe('chatbot create_post', () => {
  it('a viewer is refused before anything is created', async () => {
    const { posts, access, tool } = build('GUEST');
    const spy = jest.spyOn(posts, 'createPost');
    const res = await tool('create_post').execute(
      { content: 'hi', targetChannelIds: [] },
      CTX,
    );
    expect(res.success).toBe(false);
    expect(res.error).toContain(REFUSAL);
    expect(access.assertCan).toHaveBeenCalledWith('ws1', 'u1', 'posts:draft');
    expect(spy).not.toHaveBeenCalled();
  });

  it('a member may save a draft', async () => {
    const { posts, access, tool } = build('MEMBER');
    const spy = jest.spyOn(posts, 'createPost');
    const res = await tool('create_post').execute(
      { content: 'hi', targetChannelIds: [] },
      CTX,
    );
    expect(res.success).toBe(true);
    expect(access.assertCan).toHaveBeenCalledWith('ws1', 'u1', 'posts:draft');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('a member may schedule', async () => {
    const { tool } = build('MEMBER');
    const res = await tool('create_post').execute(
      { content: 'hi', targetChannelIds: [], scheduledAt: FUTURE },
      CTX,
    );
    expect(res.success).toBe(true);
  });

  it('a non-member is refused before anything is created', async () => {
    const { posts, tool } = build('none');
    const spy = jest.spyOn(posts, 'createPost');
    const res = await tool('create_post').execute(
      { content: 'hi', targetChannelIds: [] },
      CTX,
    );
    expect(res.success).toBe(false);
    expect(res.error).toContain(REFUSAL);
    expect(spy).not.toHaveBeenCalled();
  });

  it('the workspace approval policy refuses a covered member scheduling through the tool', async () => {
    const { posts, tool } = build('MEMBER', undefined, true);
    const schedule = jest.spyOn(posts as any, 'schedulePublishJob');
    const res = await tool('create_post').execute(
      { content: 'hi', targetChannelIds: [], scheduledAt: FUTURE },
      CTX,
    );
    expect(res.success).toBe(false);
    expect(res.error).toContain('needs approval');
    expect(schedule).not.toHaveBeenCalled();
    // A draft (no time) is still fine.
    const draft = await tool('create_post').execute(
      { content: 'hi', targetChannelIds: [] },
      CTX,
    );
    expect(draft.success).toBe(true);
  });
});

describe('chatbot update_post', () => {
  it('a viewer is refused, even on their own draft', async () => {
    const { posts, tool } = build('GUEST');
    const spy = jest.spyOn(posts, 'updatePost');
    const res = await tool('update_post').execute(
      { postId: 'p1', content: 'new' },
      CTX,
    );
    expect(res.success).toBe(false);
    expect(res.error).toContain(REFUSAL);
    expect(spy).not.toHaveBeenCalled();
  });

  it('a member may edit a draft', async () => {
    const { tool } = build('MEMBER');
    const res = await tool('update_post').execute(
      { postId: 'p1', content: 'new' },
      CTX,
    );
    expect(res.success).toBe(true);
  });

  it('a non-member is refused', async () => {
    const { posts, tool } = build('none');
    const spy = jest.spyOn(posts, 'updatePost');
    const res = await tool('update_post').execute(
      { postId: 'p1', content: 'x' },
      CTX,
    );
    expect(res.success).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('chatbot delete_post', () => {
  it('a viewer is refused, even on their own draft', async () => {
    const { posts, tool } = build('GUEST');
    const spy = jest.spyOn(posts, 'deletePost');
    const res = await tool('delete_post').execute({ postId: 'p1' }, CTX);
    expect(res.success).toBe(false);
    expect(res.error).toContain(REFUSAL);
    expect(spy).not.toHaveBeenCalled();
  });

  it('a member may delete their own scheduled post', async () => {
    const { tool } = build('MEMBER', {
      id: 'p1',
      status: 'scheduled',
      createdById: 'u1',
      jobId: 'j',
    });
    const res = await tool('delete_post').execute({ postId: 'p1' }, CTX);
    expect(res.success).toBe(true);
  });

  /**
   * QA #19 (decided 2026-12-10): deleting a post someone else made needs
   * posts:approve. This replaces "a member may delete a scheduled post"
   * (someone else's), on purpose: the assistant follows the same rule as the
   * planner.
   */
  it("a member may not delete someone else's scheduled post", async () => {
    const { tool } = build('MEMBER', {
      id: 'p1',
      status: 'scheduled',
      createdById: 'someone-else',
      jobId: 'j',
    });
    const res = await tool('delete_post').execute({ postId: 'p1' }, CTX);
    expect(res.success).toBe(false);
    expect(res.error).toContain('Only an admin or the owner');
  });

  it("an admin may delete someone else's scheduled post", async () => {
    const { tool } = build('ADMIN', {
      id: 'p1',
      status: 'scheduled',
      createdById: 'someone-else',
      jobId: 'j',
    });
    const res = await tool('delete_post').execute({ postId: 'p1' }, CTX);
    expect(res.success).toBe(true);
  });

  it('a non-member is refused', async () => {
    const { posts, tool } = build('none');
    const spy = jest.spyOn(posts, 'deletePost');
    const res = await tool('delete_post').execute({ postId: 'p1' }, CTX);
    expect(res.success).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('chatbot read tools', () => {
  it('list_posts does not consult the access service', async () => {
    const { posts, access, tool } = build('GUEST');
    jest
      .spyOn(posts, 'getWorkspacePosts' as any)
      .mockResolvedValue({ posts: [], total: 0 } as any);
    await tool('list_posts').execute({}, CTX);
    expect(access.assertCan).not.toHaveBeenCalled();
  });
});
