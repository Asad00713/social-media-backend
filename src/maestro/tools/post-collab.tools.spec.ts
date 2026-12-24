import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { gateTools, policyOf } from './capability-gate';
import { isConfirmCard, type ConfirmCard } from './confirm';
import { policyFor, type ToolPolicy } from './tool-policy';
import type { PostCollabDeps } from './post-collab.shared';
import { createPostVersionTools } from './post-versions.tools';
import { createPostCommentTools } from './post-comments.tools';
import { createPlannerNoteTools } from './planner-note.tools';
import { POST_CHANGED, createPostApprovalTools } from './post-approval.tools';

// ---------------------------------------------------------------------------
// Fixtures

const WS = 'ws1';
const OTHER_WS_POST = 'post-of-another-workspace';

function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    userId: 'u1',
    workspaceId: WS,
    role: 'ADMIN',
    turn: { tainted: false },
    ...over,
  };
}

const SEEN_AT = '2026-12-20T09:00:00.000Z';

const POST = {
  id: 'p1',
  updatedAt: new Date(SEEN_AT),
  content: 'Launch day is here — come see what we built this quarter',
  targets: [
    { platform: 'instagram' },
    { platform: 'linkedin' },
    { platform: 'instagram' },
  ],
  createdById: 'author1',
  platformContent: {},
  mediaItems: [],
};

const APPROVAL_VIEW = {
  required: true,
  state: 'pending',
  requestedBy: { id: 'author1', name: 'Sara' },
  requestedAt: '2026-12-20T10:00:00.000Z',
  approvedBy: null,
  approvedAt: null,
  rejectedBy: null,
  rejectedAt: null,
  rejectionReason: null,
  canApprove: true,
  canReject: true,
  canTurnOff: true,
  canRequest: true,
  scheduled: false,
};

function comment(over: Record<string, unknown> = {}) {
  return {
    id: 'c1',
    postId: 'p1',
    body: 'Can we swap the second image?',
    createdAt: '2026-12-20T10:00:00.000Z',
    resolvedAt: null,
    author: { id: 'other', name: 'Bilal', avatarUrl: null },
    canDelete: true,
    ...over,
  };
}

/** Every service a mock; a foreign post id is "not found", as the services do. */
function makeDeps() {
  const notFoundFor =
    (foreign: string, value: unknown) =>
    async (...args: unknown[]) => {
      if (args.includes(foreign)) throw new NotFoundException('Not found');
      return value;
    };
  return {
    versions: {
      list: jest.fn(
        notFoundFor(OTHER_WS_POST, {
          postStatus: 'draft',
          versions: [
            {
              id: 'v1',
              createdAt: '2026-12-20T10:00:00.000Z',
              author: { id: 'u1', name: 'Asad', avatarUrl: null },
              change: { kind: 'edited' },
              text: 'Old caption',
              mediaCount: 1,
              channelCount: 2,
            },
          ],
        }),
      ),
    },
    drafts: {
      restoreVersion: jest.fn(notFoundFor(OTHER_WS_POST, { id: 'p1' })),
    },
    approvals: {
      get: jest.fn(notFoundFor(OTHER_WS_POST, APPROVAL_VIEW)),
      setRequired: jest.fn(notFoundFor(OTHER_WS_POST, APPROVAL_VIEW)),
      approve: jest.fn(
        notFoundFor(OTHER_WS_POST, {
          ...APPROVAL_VIEW,
          state: 'approved',
          scheduled: true,
        }),
      ),
      reject: jest.fn(notFoundFor(OTHER_WS_POST, APPROVAL_VIEW)),
    },
    approvalsList: {
      list: jest.fn(async () => ({
        scope: 'all',
        approvalsOff: false,
        awaiting: [
          {
            postId: 'p1',
            preview: 'Launch day is here',
            author: { id: 'author1', name: 'Sara' },
            requestedAt: '2026-12-20T10:00:00.000Z',
            scheduledAt: null,
            state: 'pending',
            rejectedAt: null,
            rejectionReason: null,
            approvedBy: null,
            approvedAt: null,
            rejectedBy: null,
            canApprove: true,
            stale: false,
          },
        ],
        rejected: [],
        approved: [],
      })),
    },
    comments: {
      list: jest.fn(notFoundFor(OTHER_WS_POST, [comment()])),
      create: jest.fn(notFoundFor(OTHER_WS_POST, comment({ id: 'c2' }))),
      setResolved: jest.fn(notFoundFor(OTHER_WS_POST, comment())),
      remove: jest.fn(notFoundFor(OTHER_WS_POST, undefined)),
    },
    notes: {
      list: jest.fn(async () => [
        {
          id: 'n1',
          date: '2026-12-25',
          body: 'Holiday — no posts',
          color: 'red',
          author: { id: 'u1', name: 'Asad' },
          updatedAt: '2026-12-20T10:00:00.000Z',
        },
      ]),
      get: jest.fn(async (_ws: string, id: string) => {
        if (id !== 'n1') throw new NotFoundException('Note not found');
        return {
          id: 'n1',
          date: '2026-12-25',
          body: 'Holiday — no posts',
          color: 'red',
          author: null,
          updatedAt: '2026-12-20T10:00:00.000Z',
        };
      }),
      create: jest.fn(
        async (_ws: string, _u: string, _r: unknown, dto: object) => ({
          id: 'n2',
          ...dto,
          author: null,
          updatedAt: '2026-12-20T10:00:00.000Z',
        }),
      ),
      update: jest.fn(async () => ({
        id: 'n1',
        date: '2026-12-25',
        body: 'x',
        color: 'blue',
        author: null,
        updatedAt: '2026-12-20T10:00:00.000Z',
      })),
      remove: jest.fn(async () => undefined),
    },
    posts: {
      getPost: jest.fn(async (postId: string, workspaceId: string) => {
        if (postId !== 'p1' || workspaceId !== WS) {
          throw new NotFoundException('Post not found');
        }
        return POST;
      }),
    },
    users: {
      findOne: jest.fn(async () => ({ name: 'Sara', email: 's@x.io' })),
    },
  };
}

type Deps = ReturnType<typeof makeDeps>;

function allTools(d: Deps): AgentToolDefinition[] {
  const deps = d as unknown as PostCollabDeps;
  return [
    ...createPostVersionTools(deps),
    ...createPostCommentTools(deps),
    ...createPlannerNoteTools(deps),
    ...createPostApprovalTools(deps),
  ];
}

const VIEWER = ['posts:view', 'posts:comment'];
const MEMBER = [...VIEWER, 'posts:draft', 'posts:publish'];
const ADMIN = [...MEMBER, 'posts:approve'];

/** An access service that lets only the listed capabilities through. */
function fakeAccess(allowed: string[]) {
  return {
    assertCan: jest.fn(async (_ws: string, _u: string, cap: string) => {
      if (!allowed.includes(cap)) throw new NotFoundException('Not found');
      return 'MEMBER' as const;
    }),
  };
}

/** The tools as a turn runs them: through the capability gate. */
function gated(
  d: Deps,
  opts: { allowed?: string[]; confirmBeforeSend?: boolean } = {},
) {
  const tools = gateTools(allTools(d), {
    access: fakeAccess(opts.allowed ?? ADMIN),
    confirmBeforeSend: opts.confirmBeforeSend ?? true,
  });
  return (name: string) => {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool.handler;
  };
}

function cardText(result: unknown): string {
  expect(isConfirmCard(result)).toBe(true);
  return (result as ConfirmCard).questions[0].question;
}

function policyAt(d: Deps, name: string, action: string): ToolPolicy {
  const tool = allTools(d).find((t) => t.name === name);
  const declared = tool && policyOf(tool);
  if (!declared) throw new Error(`${name} has no policy`);
  return policyFor(declared, { action });
}

// ---------------------------------------------------------------------------

describe('team-work tools: policies', () => {
  const d = makeDeps();

  it.each([
    ['post_versions', 'list', 'posts:view', 'R0'],
    ['post_versions', 'restore', 'posts:draft', 'R1'],
    ['post_comments', 'list', 'posts:view', 'R0'],
    ['post_comments', 'add', 'posts:comment', 'R1'],
    ['post_comments', 'resolve', 'posts:comment', 'R1'],
    ['post_comments', 'reopen', 'posts:comment', 'R1'],
    ['post_comments', 'delete', 'posts:comment', 'R2'],
    ['planner_note', 'list', 'posts:view', 'R0'],
    ['planner_note', 'create', 'posts:publish', 'R1'],
    ['planner_note', 'update', 'posts:publish', 'R1'],
    ['planner_note', 'delete', 'posts:publish', 'R2'],
    ['post_approval', 'list', 'posts:draft', 'R0'],
    ['post_approval', 'status', 'posts:view', 'R0'],
    ['post_approval', 'request', 'posts:draft', 'R1'],
    ['post_approval', 'withdraw', 'posts:draft', 'R1'],
    ['post_approval', 'approve', 'posts:approve', 'R2'],
    ['post_approval', 'reject', 'posts:approve', 'R2'],
  ])(
    '%s %s → %s %s (the REST route’s capability)',
    (tool, action, access, risk) => {
      const p = policyAt(d, tool, action);
      expect(p.access).toBe(access);
      expect(p.risk).toBe(risk);
    },
  );

  it.each([
    ['post_comments', 'delete'],
    ['planner_note', 'delete'],
    ['post_approval', 'approve'],
    ['post_approval', 'reject'],
  ])(
    '%s %s always confirms, web only, with server-built text',
    (tool, action) => {
      const p = policyAt(d, tool, action);
      expect(p.alwaysConfirm).toBe(true);
      expect(p.bridge).toBe('web-only');
      expect(typeof p.confirm).toBe('function');
    },
  );

  it('an unknown action falls to the strictest policy, never a free write', () => {
    for (const tool of ['post_comments', 'planner_note', 'post_approval']) {
      const p = policyAt(d, tool, 'drop_table');
      expect(p.risk).toBe('R2');
      expect(p.alwaysConfirm).toBe(true);
    }
  });

  it('team comments are internal: reading them does not taint the turn', async () => {
    const dd = makeDeps();
    expect(policyAt(dd, 'post_comments', 'list').taints).toBe(false);
    const c = ctx();
    await gated(dd)('post_comments')({ action: 'list', postId: 'p1' }, c);
    expect(c.turn?.tainted).toBe(false);
  });
});

describe('post_approval: approve', () => {
  it('shows a card and approves nothing without the server release', async () => {
    const d = makeDeps();
    const result = await gated(d)('post_approval')(
      { action: 'approve', postId: 'p1' },
      ctx(),
    );
    expect(isConfirmCard(result)).toBe(true);
    expect(d.approvals.approve).not.toHaveBeenCalled();
  });

  it('still shows a card when the user turned confirmation off', async () => {
    const d = makeDeps();
    const result = await gated(d, { confirmBeforeSend: false })(
      'post_approval',
    )({ action: 'approve', postId: 'p1' }, ctx());
    expect(isConfirmCard(result)).toBe(true);
    expect((result as ConfirmCard).approval).toBe('web-only');
    expect((result as ConfirmCard).alwaysConfirm).toBe(true);
    expect(d.approvals.approve).not.toHaveBeenCalled();
  });

  it('a model-supplied confirmed:true releases nothing', async () => {
    const d = makeDeps();
    const result = await gated(d)('post_approval')(
      { action: 'approve', postId: 'p1', confirmed: true },
      ctx(),
    );
    expect(isConfirmCard(result)).toBe(true);
    expect(d.approvals.approve).not.toHaveBeenCalled();
  });

  it('the card names the post from the database: caption, author, channels', async () => {
    const d = makeDeps();
    const text = cardText(
      await gated(d)('post_approval')(
        { action: 'approve', postId: 'p1' },
        ctx(),
      ),
    );
    expect(d.posts.getPost).toHaveBeenCalledWith('p1', WS);
    expect(text).toContain('Launch day is here');
    expect(text).toContain('by Sara');
    // De-duplicated platforms, in order.
    expect(text).toContain('going to instagram, linkedin');
    expect(text).not.toContain('instagram, linkedin, instagram');
  });

  it('approves through the REST service once the server released it', async () => {
    const d = makeDeps();
    const result = (await gated(d)('post_approval')(
      { action: 'approve', postId: 'p1', postVersion: SEEN_AT },
      ctx({ approved: true }),
    )) as { ok: boolean; scheduled: boolean };
    expect(d.approvals.approve).toHaveBeenCalledWith(WS, 'p1', 'u1', 'ADMIN');
    expect(result.ok).toBe(true);
    expect(result.scheduled).toBe(true);
  });

  it('a post from another workspace is refused before any card', async () => {
    const d = makeDeps();
    await expect(
      gated(d)('post_approval')(
        { action: 'approve', postId: OTHER_WS_POST },
        ctx(),
      ),
    ).rejects.toThrow('Post not found');
    expect(d.approvals.approve).not.toHaveBeenCalled();
  });

  it('a member (no posts:approve) is refused, even when released', async () => {
    const d = makeDeps();
    await expect(
      gated(d, { allowed: MEMBER })('post_approval')(
        { action: 'approve', postId: 'p1' },
        ctx({ role: 'MEMBER', approved: true }),
      ),
    ).rejects.toThrow(/role/i);
    expect(d.approvals.approve).not.toHaveBeenCalled();
  });
});

describe('post_approval: reject', () => {
  it('without a reason is refused before any card', async () => {
    const d = makeDeps();
    for (const reason of [undefined, '', '   ']) {
      await expect(
        gated(d)('post_approval')(
          { action: 'reject', postId: 'p1', reason },
          ctx(),
        ),
      ).rejects.toThrow(/reason/);
    }
    expect(d.posts.getPost).not.toHaveBeenCalled();
    expect(d.approvals.reject).not.toHaveBeenCalled();
  });

  it('without a reason is refused on the released path too', async () => {
    const d = makeDeps();
    await expect(
      gated(d)('post_approval')(
        { action: 'reject', postId: 'p1', reason: '  ' },
        ctx({ approved: true }),
      ),
    ).rejects.toThrow(/reason/);
    expect(d.approvals.reject).not.toHaveBeenCalled();
  });

  it('the card quotes the reason and names the post; nothing is sent back yet', async () => {
    const d = makeDeps();
    const text = cardText(
      await gated(d)('post_approval')(
        { action: 'reject', postId: 'p1', reason: 'Use the new logo' },
        ctx(),
      ),
    );
    expect(text).toContain('"Use the new logo"');
    expect(text).toContain('by Sara');
    expect(d.approvals.reject).not.toHaveBeenCalled();
  });

  it('sends back with the trimmed reason once released', async () => {
    const d = makeDeps();
    await gated(d)('post_approval')(
      {
        action: 'reject',
        postId: 'p1',
        reason: '  Use the new logo ',
        postVersion: SEEN_AT,
      },
      ctx({ approved: true }),
    );
    expect(d.approvals.reject).toHaveBeenCalledWith(
      WS,
      'p1',
      'u1',
      'ADMIN',
      'Use the new logo',
    );
  });
});

describe('post_approval: list, status, request, withdraw', () => {
  it('list reads the board for the caller and links each draft', async () => {
    const d = makeDeps();
    const result = (await gated(d)('post_approval')(
      { action: 'list' },
      ctx(),
    )) as { kind: string; refs: { kind: string; id: string }[] };
    expect(d.approvalsList.list).toHaveBeenCalledWith(WS, 'u1', 'ADMIN');
    expect(result.kind).toBe('refs');
    expect(result.refs).toEqual([
      expect.objectContaining({ kind: 'draft', id: 'p1' }),
    ]);
  });

  it('request and withdraw run directly through setRequired(true/false)', async () => {
    const d = makeDeps();
    const run = gated(d, { allowed: MEMBER })('post_approval');
    const member = ctx({ role: 'MEMBER' });
    const asked = await run({ action: 'request', postId: 'p1' }, member);
    expect(isConfirmCard(asked)).toBe(false);
    expect(d.approvals.setRequired).toHaveBeenLastCalledWith(
      WS,
      'p1',
      'u1',
      'MEMBER',
      true,
    );
    await run({ action: 'withdraw', postId: 'p1' }, member);
    expect(d.approvals.setRequired).toHaveBeenLastCalledWith(
      WS,
      'p1',
      'u1',
      'MEMBER',
      false,
    );
  });

  it('status of a post in another workspace is not found', async () => {
    const d = makeDeps();
    await expect(
      gated(d)('post_approval')(
        { action: 'status', postId: OTHER_WS_POST },
        ctx(),
      ),
    ).rejects.toThrow('Not found');
  });

  it('a viewer cannot ask for approval', async () => {
    const d = makeDeps();
    await expect(
      gated(d, { allowed: VIEWER })('post_approval')(
        { action: 'request', postId: 'p1' },
        ctx({ role: 'GUEST' }),
      ),
    ).rejects.toThrow(/role/i);
    expect(d.approvals.setRequired).not.toHaveBeenCalled();
  });
});

describe('post_comments', () => {
  it('add posts the trimmed body as the caller', async () => {
    const d = makeDeps();
    await gated(d, { allowed: VIEWER })('post_comments')(
      { action: 'add', postId: 'p1', body: '  Looks good  ' },
      ctx({ role: 'GUEST' }),
    );
    expect(d.comments.create).toHaveBeenCalledWith(
      WS,
      'p1',
      'u1',
      'GUEST',
      'Looks good',
    );
  });

  it('add with an empty body writes nothing', async () => {
    const d = makeDeps();
    await expect(
      gated(d)('post_comments')(
        { action: 'add', postId: 'p1', body: '   ' },
        ctx(),
      ),
    ).rejects.toThrow(/text/);
    expect(d.comments.create).not.toHaveBeenCalled();
  });

  it('resolve and reopen set resolved true / false', async () => {
    const d = makeDeps();
    const run = gated(d)('post_comments');
    await run({ action: 'resolve', postId: 'p1', commentId: 'c1' }, ctx());
    expect(d.comments.setResolved).toHaveBeenLastCalledWith(
      WS,
      'p1',
      'c1',
      'u1',
      'ADMIN',
      true,
    );
    await run({ action: 'reopen', postId: 'p1', commentId: 'c1' }, ctx());
    expect(d.comments.setResolved).toHaveBeenLastCalledWith(
      WS,
      'p1',
      'c1',
      'u1',
      'ADMIN',
      false,
    );
  });

  it('a comment on another workspace’s post is not found', async () => {
    const d = makeDeps();
    await expect(
      gated(d)('post_comments')(
        { action: 'list', postId: OTHER_WS_POST },
        ctx(),
      ),
    ).rejects.toThrow('Not found');
    await expect(
      gated(d)('post_comments')(
        { action: 'delete', postId: OTHER_WS_POST, commentId: 'c1' },
        ctx(),
      ),
    ).rejects.toThrow('Not found');
    expect(d.comments.remove).not.toHaveBeenCalled();
  });

  it('delete always shows a card first, naming the comment', async () => {
    const d = makeDeps();
    const result = await gated(d, { confirmBeforeSend: false })(
      'post_comments',
    )({ action: 'delete', postId: 'p1', commentId: 'c1' }, ctx());
    const text = cardText(result);
    expect(text).toContain('by Bilal');
    expect(text).toContain('swap the second image');
    expect((result as ConfirmCard).approval).toBe('web-only');
    expect(d.comments.remove).not.toHaveBeenCalled();
  });

  it('a member cannot delete someone else’s comment: no card is offered', async () => {
    const d = makeDeps();
    d.comments.list.mockResolvedValueOnce([comment({ canDelete: false })]);
    await expect(
      gated(d, { allowed: MEMBER })('post_comments')(
        { action: 'delete', postId: 'p1', commentId: 'c1' },
        ctx({ role: 'MEMBER' }),
      ),
    ).rejects.toThrow(/author or an admin/);
    expect(d.comments.remove).not.toHaveBeenCalled();
  });

  it('a released delete still goes through the service’s author-or-admin rule', async () => {
    const d = makeDeps();
    d.comments.remove.mockRejectedValueOnce(
      new ForbiddenException('Only its author or an admin can delete it'),
    );
    await expect(
      gated(d, { allowed: MEMBER })('post_comments')(
        { action: 'delete', postId: 'p1', commentId: 'c1' },
        ctx({ role: 'MEMBER', approved: true }),
      ),
    ).rejects.toThrow(/author or an admin/);
    expect(d.comments.remove).toHaveBeenCalledWith(
      WS,
      'p1',
      'c1',
      'u1',
      'MEMBER',
    );
  });

  it('a delete on a missing comment id is refused before any card', async () => {
    const d = makeDeps();
    await expect(
      gated(d)('post_comments')(
        { action: 'delete', postId: 'p1', commentId: 'nope' },
        ctx(),
      ),
    ).rejects.toThrow(/Comment not found/);
  });
});

describe('planner_note', () => {
  it('create defaults the colour and writes for this workspace', async () => {
    const d = makeDeps();
    await gated(d, { allowed: MEMBER })('planner_note')(
      { action: 'create', date: '2026-12-25', body: ' Holiday ' },
      ctx({ role: 'MEMBER' }),
    );
    expect(d.notes.create).toHaveBeenCalledWith(WS, 'u1', 'MEMBER', {
      date: '2026-12-25',
      body: 'Holiday',
      color: 'amber',
    });
  });

  it('create refuses a date that is not a real day', async () => {
    const d = makeDeps();
    await expect(
      gated(d)('planner_note')(
        { action: 'create', date: '2026-02-30', body: 'x' },
        ctx(),
      ),
    ).rejects.toThrow(/yyyy-MM-dd/);
    expect(d.notes.create).not.toHaveBeenCalled();
  });

  it('update with nothing to change writes nothing', async () => {
    const d = makeDeps();
    await expect(
      gated(d)('planner_note')({ action: 'update', noteId: 'n1' }, ctx()),
    ).rejects.toThrow(/body or colour/);
    expect(d.notes.update).not.toHaveBeenCalled();
  });

  it('a viewer cannot write a note', async () => {
    const d = makeDeps();
    await expect(
      gated(d, { allowed: VIEWER })('planner_note')(
        { action: 'create', date: '2026-12-25', body: 'x' },
        ctx({ role: 'GUEST' }),
      ),
    ).rejects.toThrow(/role/i);
    expect(d.notes.create).not.toHaveBeenCalled();
  });

  it('delete shows a card naming the note, and deletes only once released', async () => {
    const d = makeDeps();
    const run = gated(d)('planner_note');
    const text = cardText(await run({ action: 'delete', noteId: 'n1' }, ctx()));
    expect(text).toContain('2026-12-25');
    expect(text).toContain('Holiday');
    expect(d.notes.remove).not.toHaveBeenCalled();

    await run(
      {
        action: 'delete',
        noteId: 'n1',
        noteVersion: '2026-12-20T10:00:00.000Z',
      },
      ctx({ approved: true }),
    );
    expect(d.notes.remove).toHaveBeenCalledWith(WS, 'n1', 'u1', 'ADMIN');
  });

  it('a note edited after its card was shown is not deleted', async () => {
    const d = makeDeps();
    await expect(
      gated(d)('planner_note')(
        {
          action: 'delete',
          noteId: 'n1',
          noteVersion: '2026-12-19T00:00:00.000Z',
        },
        ctx({ approved: true }),
      ),
    ).rejects.toThrow(/changed after you saw the card/);
    expect(d.notes.remove).not.toHaveBeenCalled();
  });

  it('the delete card pins the note version it showed', async () => {
    const d = makeDeps();
    const card = (await gated(d)('planner_note')(
      { action: 'delete', noteId: 'n1', noteVersion: 'forged' },
      ctx(),
    )) as ConfirmCard;
    expect(card.pendingAction?.args.noteVersion).toBe(
      '2026-12-20T10:00:00.000Z',
    );
  });

  it('a note id from another workspace is refused before any card', async () => {
    const d = makeDeps();
    await expect(
      gated(d)('planner_note')({ action: 'delete', noteId: 'foreign' }, ctx()),
    ).rejects.toThrow('Note not found');
    expect(d.notes.get).toHaveBeenCalledWith(WS, 'foreign');
  });
});

describe('post_versions', () => {
  it('list reads this workspace’s post history', async () => {
    const d = makeDeps();
    const result = (await gated(d, { allowed: VIEWER })('post_versions')(
      { action: 'list', postId: 'p1' },
      ctx({ role: 'GUEST' }),
    )) as { canRestore: boolean; versions: { id: string }[] };
    expect(d.versions.list).toHaveBeenCalledWith(WS, 'p1');
    expect(result.canRestore).toBe(true);
    expect(result.versions.map((v) => v.id)).toEqual(['v1']);
  });

  it('restore runs directly (no card) through the composer’s restore', async () => {
    const d = makeDeps();
    const result = await gated(d, { allowed: MEMBER })('post_versions')(
      { action: 'restore', postId: 'p1', versionId: 'v1' },
      ctx({ role: 'MEMBER' }),
    );
    expect(isConfirmCard(result)).toBe(false);
    expect(d.drafts.restoreVersion).toHaveBeenCalledWith(
      WS,
      'p1',
      'v1',
      'u1',
      'MEMBER',
    );
  });

  it('restore without a version id writes nothing', async () => {
    const d = makeDeps();
    await expect(
      gated(d)('post_versions')({ action: 'restore', postId: 'p1' }, ctx()),
    ).rejects.toThrow(/version id/);
    expect(d.drafts.restoreVersion).not.toHaveBeenCalled();
  });

  it('a viewer cannot restore', async () => {
    const d = makeDeps();
    await expect(
      gated(d, { allowed: VIEWER })('post_versions')(
        { action: 'restore', postId: 'p1', versionId: 'v1' },
        ctx({ role: 'GUEST' }),
      ),
    ).rejects.toThrow(/role/i);
    expect(d.drafts.restoreVersion).not.toHaveBeenCalled();
  });

  it('a post from another workspace is not found', async () => {
    const d = makeDeps();
    await expect(
      gated(d)('post_versions')(
        { action: 'list', postId: OTHER_WS_POST },
        ctx(),
      ),
    ).rejects.toThrow('Not found');
  });
});

describe('pinned versions (approve / reject)', () => {
  /** The card, then its stored pending action released as the server does. */
  async function cardThenRelease(d: Deps, args: Record<string, unknown>) {
    const run = gated(d)('post_approval');
    const card = (await run(args, ctx())) as ConfirmCard;
    expect(card.pendingAction?.tool).toBe('post_approval');
    return () => run(card.pendingAction!.args, ctx({ approved: true }));
  }

  it('the card stores the draft version it showed', async () => {
    const d = makeDeps();
    const card = (await gated(d)('post_approval')(
      { action: 'approve', postId: 'p1' },
      ctx(),
    )) as ConfirmCard;
    expect(card.pendingAction).toEqual({
      tool: 'post_approval',
      args: {
        action: 'approve',
        postId: 'p1',
        postVersion: SEEN_AT,
        // The gate pins the card time on every card it raises.
        cardRaisedAt: expect.any(String),
      },
      yesLabel: 'Yes, approve',
    });
  });

  it('unchanged since the card: the release approves', async () => {
    const d = makeDeps();
    const release = await cardThenRelease(d, {
      action: 'approve',
      postId: 'p1',
    });
    await release();
    expect(d.approvals.approve).toHaveBeenCalledTimes(1);
  });

  it('edited after the card: the release is refused and approves nothing', async () => {
    const d = makeDeps();
    const release = await cardThenRelease(d, {
      action: 'approve',
      postId: 'p1',
    });
    d.posts.getPost.mockResolvedValueOnce({
      ...POST,
      updatedAt: new Date('2026-12-20T09:05:00.000Z'),
    } as never);
    await expect(release()).rejects.toThrow(POST_CHANGED);
    expect(d.approvals.approve).not.toHaveBeenCalled();
  });

  it('edited after the card: a send-back is refused too', async () => {
    const d = makeDeps();
    const release = await cardThenRelease(d, {
      action: 'reject',
      postId: 'p1',
      reason: 'Fix the date',
    });
    d.posts.getPost.mockResolvedValueOnce({
      ...POST,
      updatedAt: new Date('2026-12-20T09:05:00.000Z'),
    } as never);
    await expect(release()).rejects.toThrow(POST_CHANGED);
    expect(d.approvals.reject).not.toHaveBeenCalled();
  });

  it('a model-supplied version is ignored: the card pins the real one', async () => {
    const d = makeDeps();
    const card = (await gated(d)('post_approval')(
      { action: 'approve', postId: 'p1', postVersion: 'forged' },
      ctx(),
    )) as ConfirmCard;
    expect(card.pendingAction?.args.postVersion).toBe(SEEN_AT);
  });

  it('a release with no pinned version is refused', async () => {
    const d = makeDeps();
    await expect(
      gated(d)('post_approval')(
        { action: 'approve', postId: 'p1' },
        ctx({ approved: true }),
      ),
    ).rejects.toThrow(POST_CHANGED);
    expect(d.approvals.approve).not.toHaveBeenCalled();
  });

  it('the pinned key is in the schema, so the approval path keeps it', () => {
    const d = makeDeps();
    const tool = allTools(d).find((t) => t.name === 'post_approval')!;
    expect(tool.inputSchema).toHaveProperty('postVersion');
    const notes = allTools(d).find((t) => t.name === 'planner_note')!;
    expect(notes.inputSchema).toHaveProperty('noteVersion');
  });

  it('the gate refuses a pin its policy does not declare', async () => {
    const tool: AgentToolDefinition = {
      name: 'stray_pin',
      description: 'x',
      inputSchema: {},
      handler: jest.fn(async () => ({ ok: true })),
      policy: {
        access: 'read',
        risk: 'R2',
        alwaysConfirm: true,
        confirm: () => ({ summary: 's', yesLabel: 'Yes', pin: { sneaky: 1 } }),
      },
    };
    const [gatedTool] = gateTools([tool], {
      access: fakeAccess([]),
      confirmBeforeSend: true,
    });
    await expect(gatedTool.handler({}, ctx())).rejects.toThrow(/sneaky/);
  });
});
