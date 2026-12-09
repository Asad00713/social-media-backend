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

const CTX: ToolContext = { userId: 'u1', workspaceId: 'ws-1' };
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
  const created: Created[] = [];
  const channelCalls: string[] = [];
  const posts = {
    createPost: jest.fn(
      (workspaceId: string, userId: string, dto: Record<string, unknown>) => {
        if (opts.createError) return Promise.reject(opts.createError);
        created.push({ workspaceId, userId, dto });
        const scheduledAt = dto.scheduledAt as Date | undefined;
        return Promise.resolve({
          id: 'new-post',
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
        });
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
  };
  const tools = createPostComposeTools(posts, compose, {
    confirmBeforeSend: opts.confirmBeforeSend ?? true,
  });
  return { tools, created, channelCalls, posts };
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

  it('turns a service refusal into ok:false instead of throwing', async () => {
    const h = harness({
      createError: new BadRequestException('Queue limit reached'),
    });
    const result = (await tool(h.tools, 'create_post').handler(
      { ...BASE, confirmed: true },
      CTX,
    )) as { ok: boolean; message: string };
    expect(result).toEqual(
      expect.objectContaining({ ok: false, message: 'Queue limit reached' }),
    );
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

  it('with confirm-before-send OFF, a stated time still only PROPOSES', async () => {
    const h = harness({ confirmBeforeSend: false });
    const result = (await tool(h.tools, 'schedule_post').handler(
      { ...BASE, scheduledAt: '2031-03-04T17:00' },
      CTX,
    )) as PostPreviewResult;
    expect(result.kind).toBe(POST_PREVIEW_KIND);
    expect(result.proposal.scheduledAt).toBe(FUTURE_ISO);
    expect(h.created).toHaveLength(0);
  });

  it('confirmed:true schedules at exactly the stated instant', async () => {
    const h = harness();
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
    expect(card.pendingAction.args.scheduledAt).toBe('2031-03-04T17:00');
    expect(h.created).toHaveLength(0);

    // What resolveApproval does with it.
    const parsed = z
      .object(def.inputSchema as Record<string, z.ZodTypeAny>)
      .parse({ ...card.pendingAction.args, confirmed: true });
    await def.handler(parsed, CTX);
    expect((h.created[0].dto.scheduledAt as Date).toISOString()).toBe(
      FUTURE_ISO,
    );
  });
});
