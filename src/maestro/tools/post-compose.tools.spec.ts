import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import type { PostService } from '../../posts/services/post.service';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import {
  createPostComposeTools,
  type PostComposeDeps,
} from './post-compose.tools';
import { runTool } from './run-tool';
import { isReferencePayload, type ReferencePayload } from './references';
import {
  POST_PREVIEW_KIND,
  isPostPreview,
  type PostPreviewResult,
} from './post-preview';

const CTX: ToolContext = {
  userId: 'u1',
  workspaceId: 'ws-1',
  conversationId: 'conv-1',
};
const KARACHI = 'Asia/Karachi';

/** Far in the future so the suite cannot rot into "that time has passed". */
const FUTURE_ISO = '2031-03-04T12:00:00.000Z';

function channel(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    platform: 'instagram',
    displayName: 'Acme IG',
    accountName: 'acme',
    username: 'acme.co',
    profilePictureUrl: 'https://cdn.test/a.png',
    connectionStatus: 'connected',
    isActive: true,
    category: 'social',
    ...over,
  };
}

interface Created {
  workspaceId: string;
  userId: string;
  dto: Record<string, unknown>;
}

function harness(
  opts: {
    channels?: Record<string, unknown>[];
    timezone?: string | null;
    confirmBeforeSend?: boolean;
    createError?: Error;
  } = {},
) {
  // The conversation: what the tools proposed, as streamMessage persists it.
  const messages: Msg[] = [];
  const previews = {
    getRecentMessages: jest.fn(() =>
      Promise.resolve(messages.map((m) => structuredClone(m))),
    ),
    claimMessageMetadataKey: jest.fn(
      (id: string, key: string, value: Record<string, unknown>) => {
        const m = messages.find((x) => x.id === id);
        if (!m || m.metadata[key] != null) return Promise.resolve(false);
        m.metadata[key] = value;
        return Promise.resolve(true);
      },
    ),
    setMessageMetadataKey: jest.fn(
      (id: string, key: string, value: Record<string, unknown> | null) => {
        const m = messages.find((x) => x.id === id);
        if (m) {
          if (value === null) delete m.metadata[key];
          else m.metadata[key] = value;
        }
        return Promise.resolve();
      },
    ),
  };
  const created: Created[] = [];
  const rows: Record<string, unknown>[] = [];
  /** Every createPost call, failed ones included. */
  const attempts: string[] = [];
  const channelCalls: string[] = [];
  const posts = {
    // Scheduled rows at an instant, as the real query returns them.
    getScheduledPosts: jest.fn((workspaceId: string, from: Date, to: Date) =>
      Promise.resolve(
        rows.filter((r) => {
          const at = r.scheduledAt as Date | null;
          return (
            r.workspaceId === workspaceId &&
            r.status === 'scheduled' &&
            at !== null &&
            at.getTime() >= from.getTime() &&
            at.getTime() <= to.getTime()
          );
        }),
      ),
    ),
    getPost: jest.fn((id: string) => {
      const row = rows.find((r) => r.id === id);
      return row
        ? Promise.resolve(row)
        : Promise.reject(new Error('Post not found'));
    }),
    createPost: jest.fn(
      (workspaceId: string, userId: string, dto: Record<string, unknown>) => {
        attempts.push(workspaceId);
        if (opts.createError) return Promise.reject(opts.createError);
        created.push({ workspaceId, userId, dto });
        const scheduledAt = dto.scheduledAt as Date | undefined;
        const row = {
          id: `new-post${created.length > 1 ? `-${created.length}` : ''}`,
          workspaceId,
          status: scheduledAt ? 'scheduled' : 'draft',
          content: dto.content,
          mediaItems: dto.mediaItems ?? [],
          targets: (dto.targetChannelIds as string[]).map((id) => ({
            channelId: id,
            platform: 'instagram',
            status: 'draft',
          })),
          platformContent: {},
          scheduledAt: scheduledAt ?? null,
          publishedAt: null,
        };
        rows.push(row);
        return Promise.resolve(row);
      },
    ),
  } as unknown as PostService;
  const compose: PostComposeDeps = {
    channels: {
      getWorkspaceChannels: jest.fn((workspaceId: string) => {
        channelCalls.push(workspaceId);
        return Promise.resolve(opts.channels ?? [channel()]);
      }),
    } as never,
    workspaces: {
      findDetail: jest.fn(() =>
        Promise.resolve({
          timezone: 'timezone' in opts ? opts.timezone : KARACHI,
        }),
      ),
    } as never,
    previews,
  };
  const tools = createPostComposeTools(posts, compose, {
    confirmBeforeSend: opts.confirmBeforeSend ?? true,
  });
  return { tools, created, rows, attempts, channelCalls, posts, messages };
}

interface Msg {
  id: string;
  role: string;
  metadata: Record<string, unknown>;
}
type H = ReturnType<typeof harness>;

/**
 * Show the user a preview, and persist it the way streamMessage does: a
 * preview result as `maestroPostPreview`; a confirm card as `maestroQuestion`
 * plus the preview riding on it. Returns the message id and the raw result.
 */
async function propose(
  h: H,
  name: string,
  args: Record<string, unknown>,
  id = `msg-${h.messages.length + 1}`,
) {
  const outcome = await runTool(tool(h.tools, name), args, CTX);
  const result = JSON.parse(outcome.text) as Record<string, unknown>;
  const metadata: Record<string, unknown> = {};
  if (result.kind === POST_PREVIEW_KIND) {
    // Stored the way streamMessage stores it: the preview minus the envelope.
    const preview = { ...result };
    for (const key of ['kind', 'ok', 'instruction']) delete preview[key];
    metadata.maestroPostPreview = preview;
  } else if (result.kind === 'question') {
    metadata.maestroQuestion = {
      questions: result.questions,
      pendingAction: result.pendingAction,
    };
    metadata.maestroPostPreview = result.postPreview;
  }
  h.messages.push({ id, role: 'assistant', metadata });
  return { id, result };
}

function commitOf(h: H, id: string) {
  return h.messages.find((m) => m.id === id)?.metadata.maestroPostCommit;
}

function tool(tools: AgentToolDefinition[], name: string): AgentToolDefinition {
  const found = tools.find((t) => t.name === name);
  if (!found) throw new Error(`tool ${name} not registered`);
  return found;
}

const BASE = { content: 'Autumn drop is live', channelIds: ['1'] };

describe('create_post', () => {
  it('returns a preview card and writes NOTHING on the first call', async () => {
    const h = harness();
    const result = (await tool(h.tools, 'create_post').handler(
      { ...BASE, mediaUrls: ['https://cdn.test/1.jpg'] },
      CTX,
    )) as PostPreviewResult;

    expect(result.kind).toBe(POST_PREVIEW_KIND);
    expect(result.intent).toBe('draft');
    expect(result.proposal).toEqual({
      content: 'Autumn drop is live',
      channelIds: ['1'],
      mediaUrls: ['https://cdn.test/1.jpg'],
      scheduledAt: null,
    });
    expect(result.channels).toEqual([
      {
        id: '1',
        platform: 'instagram',
        name: 'Acme IG',
        username: 'acme.co',
        avatarUrl: 'https://cdn.test/a.png',
      },
    ]);
    expect(isPostPreview(result)).toBe(true);
    expect(h.created).toHaveLength(0);
  });

  it('a preview is a preview even with confirm-before-send OFF', async () => {
    const h = harness({ confirmBeforeSend: false });
    const result = (await tool(h.tools, 'create_post').handler(
      BASE,
      CTX,
    )) as PostPreviewResult;
    expect(result.kind).toBe(POST_PREVIEW_KIND);
    expect(h.created).toHaveLength(0);
  });

  it('confirmed:true saves a DRAFT — never a scheduled post', async () => {
    const h = harness();
    const { id } = await propose(h, 'create_post', {
      ...BASE,
      mediaUrls: ['https://cdn.test/1.jpg'],
    });
    const result = (await tool(h.tools, 'create_post').handler(
      {
        ...BASE,
        mediaUrls: ['https://cdn.test/1.jpg'],
        // Not in create_post's schema; a stray one must not schedule.
        scheduledAt: FUTURE_ISO,
        confirmed: true,
      },
      CTX,
    )) as ReferencePayload;

    expect(h.created).toHaveLength(1);
    expect(h.created[0].workspaceId).toBe('ws-1');
    expect(h.created[0].userId).toBe('u1');
    expect(h.created[0].dto).toEqual({
      content: 'Autumn drop is live',
      targetChannelIds: ['1'],
      mediaItems: [{ url: 'https://cdn.test/1.jpg', type: 'image' }],
    });
    expect(h.created[0].dto.scheduledAt).toBeUndefined();
    expect(isReferencePayload(result)).toBe(true);
    expect(result.refs[0]).toEqual(
      expect.objectContaining({ kind: 'draft', id: 'new-post' }),
    );
    // The preview it came from is now used, and says what it became.
    expect(commitOf(h, id)).toEqual(
      expect.objectContaining({ action: 'save', postId: 'new-post' }),
    );
  });

  // The model may not decide on its own that the user said yes: a commit
  // needs an open preview of this post in the chat.
  it('confirmed:true with no preview shown is refused, nothing written', async () => {
    const h = harness();
    const result = (await tool(h.tools, 'create_post').handler(
      { ...BASE, confirmed: true },
      CTX,
    )) as { ok: boolean; message: string };
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/no open preview/i);
    expect(h.created).toHaveLength(0);
  });

  it('confirmed:true for a DIFFERENT post than the preview is refused', async () => {
    const h = harness();
    await propose(h, 'create_post', BASE);
    const result = (await tool(h.tools, 'create_post').handler(
      { ...BASE, content: 'Something else entirely', confirmed: true },
      CTX,
    )) as { ok: boolean };
    expect(result.ok).toBe(false);
    expect(h.created).toHaveLength(0);
  });

  it('a typed "yes" twice makes one post', async () => {
    const h = harness();
    await propose(h, 'create_post', BASE);
    const save = () =>
      tool(h.tools, 'create_post').handler({ ...BASE, confirmed: true }, CTX);
    await save();
    const second = (await save()) as { ok: boolean };
    expect(second.ok).toBe(false);
    expect(h.created).toHaveLength(1);
  });

  it('a click on a superseded preview says it was replaced', async () => {
    const h = harness();
    const { id } = await propose(h, 'create_post', BASE);
    h.messages.find((m) => m.id === id)!.metadata.maestroPostCommit = {
      action: 'superseded',
      at: '2031-01-01T00:00:00.000Z',
      supersededBy: 'msg-9',
    };
    const result = (await tool(h.tools, 'create_post').handler(
      { ...BASE, confirmed: true },
      { ...CTX, commitPreview: { messageId: id, action: 'save' } },
    )) as { ok: boolean; message: string };
    expect(result.ok).toBe(false);
    expect(result.message).toBe(
      'This draft was replaced by a newer version — use the latest card.',
    );
    expect(h.created).toHaveLength(0);
  });

  // A card naming one preview must not commit a different post (a turn can
  // store a schedule card and then a second, different preview).
  it('refuses a server-named preview that proposes a different post', async () => {
    const h = harness();
    const { id } = await propose(h, 'create_post', {
      ...BASE,
      content: 'The other post',
    });
    const result = (await tool(h.tools, 'create_post').handler(
      { ...BASE, confirmed: true },
      { ...CTX, commitPreview: { messageId: id, action: 'save' } },
    )) as { ok: boolean };
    expect(result.ok).toBe(false);
    expect(h.created).toHaveLength(0);
    expect(commitOf(h, id)).toBeUndefined();
  });

  it('reads channels of the caller workspace, never one passed as an argument', async () => {
    const h = harness();
    await tool(h.tools, 'create_post').handler(
      { ...BASE, workspaceId: 'ws-evil' },
      CTX,
    );
    expect(h.channelCalls).toEqual(['ws-1']);
  });

  it.each([
    ['an unknown channel', { channelIds: ['99'] }, /not found/i],
    [
      'a non-numeric channel id',
      { channelIds: ['instagram'] },
      /list_channels/,
    ],
    ['no channels', { channelIds: [] }, /at least one channel/i],
    ['no text and no media', { content: '   ' }, /text or an image/i],
    [
      'a non-http media URL',
      { mediaUrls: ['file:///etc/passwd'] },
      /public image URL/i,
    ],
  ])('refuses %s with ok:false and writes nothing', async (_l, over, msg) => {
    const h = harness();
    const result = (await tool(h.tools, 'create_post').handler(
      { ...BASE, ...over, confirmed: true },
      CTX,
    )) as { ok: boolean; message: string };
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(msg);
    expect(h.created).toHaveLength(0);
  });

  it.each([
    ['disconnected', { connectionStatus: 'expired' }, /reconnect/i],
    ['locked by the plan', { isActive: false }, /locked/i],
    [
      'an integration, not a publishing channel',
      { category: 'integration' },
      /can't publish/i,
    ],
  ])('refuses a channel that is %s', async (_l, over, msg) => {
    const h = harness({ channels: [channel(over)] });
    const result = (await tool(h.tools, 'create_post').handler(
      { ...BASE, confirmed: true },
      CTX,
    )) as { ok: boolean; message: string };
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(msg);
    expect(h.created).toHaveLength(0);
  });

  it('turns a service refusal into ok:false and reopens the preview', async () => {
    const h = harness({
      createError: new BadRequestException('Queue limit reached'),
    });
    const { id } = await propose(h, 'create_post', BASE);
    const result = (await tool(h.tools, 'create_post').handler(
      { ...BASE, confirmed: true },
      CTX,
    )) as { ok: boolean; message: string };
    expect(result).toEqual(
      expect.objectContaining({ ok: false, message: 'Queue limit reached' }),
    );
    // Refused before anything was written: the user can try again.
    expect(commitOf(h, id)).toBeUndefined();
  });

  // The post may have committed before the failure (the publish queue runs
  // after the insert), so a retry must not be able to make a second one.
  it('keeps the claim when the write fails in an unknown way', async () => {
    const h = harness({ createError: new Error('Redis connection lost') });
    const { id } = await propose(h, 'create_post', BASE);
    const result = (await tool(h.tools, 'create_post').handler(
      { ...BASE, confirmed: true },
      CTX,
    )) as { ok: boolean; message: string };
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/Planner/);
    // The model's likely next move is a retry; the text has to forbid it.
    expect(result.message).toMatch(/do not retry/i);
    expect(commitOf(h, id)).toEqual(
      expect.objectContaining({ action: 'save', unknown: true }),
    );
  });

  // Two unrelated drafts can be open at once ("Instagram launch post" and
  // "LinkedIn hiring post"); "yes, save it" must commit the one it names.
  it('a typed "yes" with two unrelated previews open commits the matching one only', async () => {
    const h = harness({
      channels: [
        channel(),
        channel({ id: 2, platform: 'linkedin', displayName: 'Acme LI' }),
      ],
    });
    const hiring = { content: 'We are hiring', channelIds: ['2'] };
    const launch = await propose(h, 'create_post', BASE);
    const other = await propose(h, 'create_post', hiring);
    // The OLDER one: "the newest open preview" would be the wrong answer.
    await tool(h.tools, 'create_post').handler(
      { ...BASE, confirmed: true },
      CTX,
    );
    expect(h.created).toHaveLength(1);
    expect(h.created[0].dto.content).toBe(BASE.content);
    expect(commitOf(h, launch.id)).toEqual(
      expect.objectContaining({ action: 'save', postId: 'new-post' }),
    );
    expect(commitOf(h, other.id)).toBeUndefined();
  });
});

describe('schedule_post', () => {
  it('with no time: a preview to pick the time on, nothing written', async () => {
    const h = harness();
    const result = (await tool(h.tools, 'schedule_post').handler(
      BASE,
      CTX,
    )) as PostPreviewResult;
    expect(result.kind).toBe(POST_PREVIEW_KIND);
    expect(result.intent).toBe('schedule');
    expect(result.proposal.scheduledAt).toBeNull();
    expect(result.scheduledAtLabel).toBeNull();
    expect(h.created).toHaveLength(0);
  });

  it('with no time, even confirmed:true writes nothing', async () => {
    const h = harness();
    const result = (await tool(h.tools, 'schedule_post').handler(
      { ...BASE, confirmed: true },
      CTX,
    )) as { ok: boolean };
    expect(result.ok).toBe(false);
    expect(h.created).toHaveLength(0);
  });

  it('with a stated time: a confirm card naming it, plus the preview pre-filled with it', async () => {
    const h = harness();
    const result = (await tool(h.tools, 'schedule_post').handler(
      { ...BASE, scheduledAt: '2031-03-04T17:00' },
      CTX,
    )) as {
      kind: string;
      questions: { question: string; options: string[] }[];
      postPreview: unknown;
    };

    expect(result.kind).toBe('question');
    expect(result.questions[0].options).toEqual([
      'Yes, schedule',
      'No, cancel',
    ]);
    // The wall clock the user said, in the workspace's zone.
    expect(result.questions[0].question).toContain('Tue, Mar 4, 5:00 PM');
    expect(isPostPreview(result.postPreview)).toBe(true);
    const preview = result.postPreview as PostPreviewResult;
    expect(preview.intent).toBe('schedule');
    // 17:00 in Karachi (UTC+5) is 12:00 UTC.
    expect(preview.proposal.scheduledAt).toBe(FUTURE_ISO);
    expect(preview.scheduledAtLabel).toBe('Tue, Mar 4, 5:00 PM');
    expect(preview.timeZone).toBe(KARACHI);
    expect(h.created).toHaveLength(0);
  });

  // The card rides on the preview message. Once a typed "yes" has used the
  // preview, the card must read as closed — not as a live "Yes, schedule"
  // button that can only fail.
  it('a typed "yes" closes the confirm card riding on the preview', async () => {
    const h = harness();
    const { id } = await propose(h, 'schedule_post', {
      ...BASE,
      scheduledAt: '2031-03-04T17:00',
    });
    const result = (await tool(h.tools, 'schedule_post').handler(
      { ...BASE, scheduledAt: '2031-03-04T17:00', confirmed: true },
      CTX,
    )) as ReferencePayload;
    expect(result.data).toEqual(expect.objectContaining({ ok: true }));
    expect(h.created).toHaveLength(1);
    expect(
      h.messages.find((m) => m.id === id)?.metadata.maestroResolved,
    ).toEqual(expect.objectContaining({ approved: false, previewUsed: true }));
  });

  // Owner decision 2026-12-09: with confirmation OFF, a stated time is the
  // go-ahead — scheduled on the first call, no preview, no click.
  it('with confirm-before-send OFF, a stated time schedules on the first call', async () => {
    const h = harness({ confirmBeforeSend: false });
    const result = (await tool(h.tools, 'schedule_post').handler(
      { ...BASE, scheduledAt: '2031-03-04T17:00' },
      CTX,
    )) as ReferencePayload;
    expect(h.created).toHaveLength(1);
    expect((h.created[0].dto.scheduledAt as Date).toISOString()).toBe(
      FUTURE_ISO,
    );
    expect(result.data).toEqual(
      expect.objectContaining({ ok: true, action: 'scheduled' }),
    );
    expect(result.refs[0]).toEqual(expect.objectContaining({ id: 'new-post' }));
  });

  it('with confirm OFF and no time, it is still only a preview', async () => {
    const h = harness({ confirmBeforeSend: false });
    const result = (await tool(h.tools, 'schedule_post').handler(
      BASE,
      CTX,
    )) as PostPreviewResult;
    expect(result.kind).toBe(POST_PREVIEW_KIND);
    expect(h.created).toHaveLength(0);
  });

  it('a direct schedule closes the open previews of that post', async () => {
    const h = harness({ confirmBeforeSend: false });
    const { id } = await propose(h, 'create_post', BASE);
    await tool(h.tools, 'schedule_post').handler(
      { ...BASE, scheduledAt: '2031-03-04T17:00' },
      CTX,
    );
    expect(commitOf(h, id)).toEqual(
      expect.objectContaining({ action: 'schedule', postId: 'new-post' }),
    );
    // Its Save button can no longer make a second post.
    const again = (await tool(h.tools, 'create_post').handler(
      { ...BASE, confirmed: true },
      { ...CTX, commitPreview: { messageId: id, action: 'save' } },
    )) as { ok: boolean };
    expect(again.ok).toBe(false);
    expect(h.created).toHaveLength(1);
  });

  // A model that retries a direct schedule must not make a second post.
  it('two identical direct schedules make one post, citing the first', async () => {
    const h = harness({ confirmBeforeSend: false });
    const call = () =>
      tool(h.tools, 'schedule_post').handler(
        { ...BASE, scheduledAt: '2031-03-04T17:00' },
        CTX,
      );
    await call();
    const second = (await call()) as ReferencePayload;
    expect(h.created).toHaveLength(1);
    expect(second.data).toEqual(
      expect.objectContaining({ ok: false, alreadyScheduled: true }),
    );
    expect(second.refs[0]).toEqual(expect.objectContaining({ id: 'new-post' }));
  });

  it('a direct schedule of a different time is not a duplicate', async () => {
    const h = harness({ confirmBeforeSend: false });
    // A preview first, so the chat's ledger holds the 17:00 commit too.
    await propose(h, 'create_post', BASE);
    await tool(h.tools, 'schedule_post').handler(
      { ...BASE, scheduledAt: '2031-03-04T17:00' },
      CTX,
    );
    await tool(h.tools, 'schedule_post').handler(
      { ...BASE, scheduledAt: '2031-03-04T18:00' },
      CTX,
    );
    expect(h.created).toHaveLength(2);
  });

  it('a different post already at that instant is not a duplicate', async () => {
    const h = harness({ confirmBeforeSend: false });
    const at = { scheduledAt: '2031-03-04T17:00' };
    await tool(h.tools, 'schedule_post').handler(
      { ...BASE, content: 'Another post', ...at },
      CTX,
    );
    await tool(h.tools, 'schedule_post').handler({ ...BASE, ...at }, CTX);
    expect(h.created.map((c) => c.dto.content)).toEqual([
      'Another post',
      BASE.content,
    ]);
  });

  // The chat remembers the first schedule even when the Planner query no
  // longer finds it (moved back to draft, say): still no second post.
  it('a direct schedule already committed in this chat is refused', async () => {
    const h = harness({ confirmBeforeSend: false });
    await propose(h, 'create_post', BASE);
    const call = () =>
      tool(h.tools, 'schedule_post').handler(
        { ...BASE, scheduledAt: '2031-03-04T17:00' },
        CTX,
      );
    await call();
    h.rows[0].status = 'draft';
    const second = (await call()) as ReferencePayload;
    expect(h.created).toHaveLength(1);
    expect(second.data).toEqual(
      expect.objectContaining({ ok: false, alreadyScheduled: true }),
    );
    expect(second.refs[0]).toEqual(expect.objectContaining({ id: 'new-post' }));
  });

  it('a direct schedule after an unknown failure on the same post is refused', async () => {
    const h = harness({
      confirmBeforeSend: false,
      createError: new Error('Redis connection lost'),
    });
    await propose(h, 'create_post', BASE);
    const call = () =>
      tool(h.tools, 'schedule_post').handler(
        { ...BASE, scheduledAt: '2031-03-04T17:00' },
        CTX,
      ) as Promise<{ ok: boolean; message: string }>;
    await call();
    const second = await call();
    // Only the first call reached the service.
    expect(h.attempts).toHaveLength(1);
    expect(second.ok).toBe(false);
    expect(second.message).toMatch(/Planner/);
  });

  it('with confirm ON, confirmed:true on the FIRST call is refused', async () => {
    const h = harness();
    const result = (await tool(h.tools, 'schedule_post').handler(
      { ...BASE, scheduledAt: '2031-03-04T17:00', confirmed: true },
      CTX,
    )) as { ok: boolean };
    expect(result.ok).toBe(false);
    expect(h.created).toHaveLength(0);
  });

  it('confirmed:true for a time the user was never shown is refused', async () => {
    const h = harness();
    await propose(h, 'schedule_post', {
      ...BASE,
      scheduledAt: '2031-03-04T17:00',
    });
    const result = (await tool(h.tools, 'schedule_post').handler(
      { ...BASE, scheduledAt: '2031-03-04T18:00', confirmed: true },
      CTX,
    )) as { ok: boolean };
    expect(result.ok).toBe(false);
    expect(h.created).toHaveLength(0);
  });

  it('confirmed:true schedules at exactly the stated instant', async () => {
    const h = harness();
    await propose(h, 'schedule_post', {
      ...BASE,
      scheduledAt: '2031-03-04T17:00',
    });
    const result = (await tool(h.tools, 'schedule_post').handler(
      { ...BASE, scheduledAt: '2031-03-04T17:00', confirmed: true },
      CTX,
    )) as ReferencePayload;
    expect(h.created).toHaveLength(1);
    expect((h.created[0].dto.scheduledAt as Date).toISOString()).toBe(
      FUTURE_ISO,
    );
    expect(h.created[0].dto.targetChannelIds).toEqual(['1']);
    expect(isReferencePayload(result)).toBe(true);
    expect(result.data).toEqual(
      expect.objectContaining({
        ok: true,
        action: 'scheduled',
        localTime: 'Tue, Mar 4, 5:00 PM',
      }),
    );
  });

  it('keeps an explicit UTC instant as given (the card picker sends these)', async () => {
    const h = harness();
    await propose(h, 'schedule_post', {
      ...BASE,
      scheduledAt: '2031-03-04T09:30:00Z',
    });
    await tool(h.tools, 'schedule_post').handler(
      { ...BASE, scheduledAt: '2031-03-04T09:30:00Z', confirmed: true },
      CTX,
    );
    expect((h.created[0].dto.scheduledAt as Date).toISOString()).toBe(
      '2031-03-04T09:30:00.000Z',
    );
  });

  it('reads a wall-clock time as UTC when the workspace has no zone', async () => {
    const h = harness({ timezone: null });
    const result = (await tool(h.tools, 'schedule_post').handler(
      { ...BASE, scheduledAt: '2031-03-04T17:00' },
      CTX,
    )) as { postPreview: PostPreviewResult };
    expect(result.postPreview.proposal.scheduledAt).toBe(
      '2031-03-04T17:00:00.000Z',
    );
    expect(result.postPreview.timeZone).toBe('UTC');
  });

  it.each([
    ['a past time', '2001-01-01T10:00', /already passed/i],
    ['an unreadable time', 'next tuesday-ish', /couldn't read/i],
    ['an impossible date', '2031-02-31T10:00', /couldn't read/i],
  ])('refuses %s with ok:false, even when confirmed', async (_l, at, msg) => {
    const h = harness();
    const result = (await tool(h.tools, 'schedule_post').handler(
      { ...BASE, scheduledAt: at, confirmed: true },
      CTX,
    )) as { ok: boolean; message: string };
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(msg);
    expect(h.created).toHaveLength(0);
  });

  // "Tuesday at 5pm" — the model is told never to work out a date itself,
  // so a named day is resolved here, in the workspace's calendar.
  describe('a named day', () => {
    // Pinned: a rolling "next Tuesday" against the wall clock would rot.
    // Mon 2031-03-03 10:00 in Karachi (05:00 UTC).
    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      jest.setSystemTime(new Date('2031-03-03T05:00:00Z'));
    });
    afterEach(() => jest.useRealTimers());

    it.each([
      ['tuesday 17:00', '2031-03-04T12:00:00.000Z'],
      ['Tuesday 5:30', '2031-03-04T00:30:00.000Z'],
      ['tomorrow 09:00', '2031-03-04T04:00:00.000Z'],
      ['today 18:00', '2031-03-03T13:00:00.000Z'],
      // Today's weekday, later today: today, not a week out.
      ['monday 18:00', '2031-03-03T13:00:00.000Z'],
      // Today's weekday, already past: next week.
      ['monday 09:00', '2031-03-10T04:00:00.000Z'],
      ['sunday 08:00', '2031-03-09T03:00:00.000Z'],
    ])('reads "%s" in the workspace zone', async (said, iso) => {
      const h = harness();
      const result = (await tool(h.tools, 'schedule_post').handler(
        { ...BASE, scheduledAt: said },
        CTX,
      )) as { postPreview: PostPreviewResult };
      expect(result.postPreview.proposal.scheduledAt).toBe(iso);
    });

    // A card made Monday for "tomorrow 09:00" means Tue Mar 4. Approved on
    // Tuesday morning, re-reading "tomorrow" would say Wednesday.
    it('approving the next day schedules the time the card showed', async () => {
      const h = harness();
      const { id, result } = await propose(h, 'schedule_post', {
        ...BASE,
        scheduledAt: 'tomorrow 09:00',
      });
      const pending = (
        result as { pendingAction: { args: Record<string, unknown> } }
      ).pendingAction;
      // Tue 08:00 in Karachi.
      jest.setSystemTime(new Date('2031-03-04T03:00:00Z'));
      const def = tool(h.tools, 'schedule_post');
      const parsed = z
        .object(def.inputSchema as Record<string, z.ZodTypeAny>)
        .parse({ ...pending.args, confirmed: true });
      await def.handler(parsed, {
        ...CTX,
        commitPreview: { messageId: id, action: 'schedule' },
      });
      expect(h.created).toHaveLength(1);
      expect((h.created[0].dto.scheduledAt as Date).toISOString()).toBe(
        '2031-03-04T04:00:00.000Z',
      );
    });

    it('refuses "today" at a time already gone', async () => {
      const h = harness();
      const result = (await tool(h.tools, 'schedule_post').handler(
        { ...BASE, scheduledAt: 'today 08:00', confirmed: true },
        CTX,
      )) as { ok: boolean; message: string };
      expect(result.ok).toBe(false);
      expect(result.message).toMatch(/already passed/i);
      expect(h.created).toHaveLength(0);
    });

    it.each(['someday 10:00', 'tuesday 25:00', 'tuesday'])(
      'refuses "%s"',
      async (said) => {
        const h = harness();
        const result = (await tool(h.tools, 'schedule_post').handler(
          { ...BASE, scheduledAt: said },
          CTX,
        )) as { ok: boolean };
        expect(result.ok).toBe(false);
      },
    );
  });

  // The approval path re-runs the stored arguments: the time on the card the
  // user approved must be the time that is scheduled.
  it('the confirm card carries scheduledAt through to the approved run', async () => {
    const h = harness();
    const def = tool(h.tools, 'schedule_post');
    const outcome = await runTool(
      def,
      { ...BASE, scheduledAt: '2031-03-04T17:00' },
      CTX,
    );
    const card = JSON.parse(outcome.text) as {
      pendingAction: { tool: string; args: Record<string, unknown> };
    };
    expect(card.pendingAction.tool).toBe('schedule_post');
    // The RESOLVED instant, not the words: approval must not re-read them.
    expect(card.pendingAction.args.scheduledAt).toBe(FUTURE_ISO);
    expect(h.created).toHaveLength(0);

    // What resolveApproval does with it.
    const { id } = await propose(h, 'schedule_post', {
      ...BASE,
      scheduledAt: '2031-03-04T17:00',
    });
    const parsed = z
      .object(def.inputSchema as Record<string, z.ZodTypeAny>)
      .parse({ ...card.pendingAction.args, confirmed: true });
    await def.handler(parsed, {
      ...CTX,
      commitPreview: { messageId: id, action: 'schedule' },
    });
    expect((h.created[0].dto.scheduledAt as Date).toISOString()).toBe(
      FUTURE_ISO,
    );
  });
});
