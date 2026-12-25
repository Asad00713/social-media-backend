import { BadRequestException } from '@nestjs/common';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { gateTools } from './capability-gate';
import { isConfirmCard, type ConfirmCard } from './confirm';
import { policyFor } from './tool-policy';
import {
  composeSends,
  createComposeTools,
  managePolicy,
  type ComposeToolDeps,
} from './compose.tools';
import { prepareComposerSend } from '../../posts/composer/send-prep';
import type { ScheduleDraftDto } from '../../posts/composer/dto/schedule-draft.dto';

const WS = '11111111-1111-4111-8111-111111111111';
const POST_ID = '22222222-2222-4222-8222-222222222222';
const VIDEO_ITEM = '33333333-3333-4333-8333-333333333333';
const TZ = 'Asia/Karachi';
/** A Tuesday; 17:00 in Karachi is 12:00 UTC. */
const AT_WALL = '2030-01-15T17:00';
const AT_ISO = '2030-01-15T12:00:00.000Z';

function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    userId: 'u1',
    workspaceId: WS,
    role: 'MEMBER',
    turn: { tainted: false },
    ...over,
  };
}

function channel(id: number, platform: string, over: object = {}) {
  return {
    id,
    platform,
    displayName: `${platform} account`,
    accountName: `${platform}-acct`,
    username: `@${platform}`,
    profilePictureUrl: null,
    category: 'social',
    connectionStatus: 'connected',
    isActive: true,
    ...over,
  };
}

function postRow(over: Record<string, unknown> = {}) {
  return {
    id: POST_ID,
    workspaceId: WS,
    status: 'draft',
    content: 'Stored caption',
    mediaItems: [],
    targets: [{ channelId: '12', platform: 'twitter' }],
    platformContent: {},
    metadata: { title: 'Stored title' },
    scheduledAt: null,
    ...over,
  };
}

function storedDraft(over: Record<string, unknown> = {}) {
  return {
    id: POST_ID,
    workspaceId: WS,
    createdById: 'u1',
    status: 'draft',
    base: {
      text: 'Stored caption',
      mediaItems: [],
      hashtags: [],
      mentions: [],
    },
    perPlatform: {},
    channels: [
      {
        channelId: '12',
        platform: 'twitter',
        publishStatus: 'queued',
        retryCount: 0,
      },
    ],
    schedule: { mode: 'now' },
    createdAt: '',
    updatedAt: '',
    ...over,
  };
}

function approvalView(over: Record<string, unknown> = {}) {
  return {
    required: false,
    state: 'none',
    canApprove: false,
    canRequest: true,
    rejectedAt: null,
    ...over,
  };
}

function makeDeps(
  over: { covers?: boolean; row?: object; draft?: object } = {},
) {
  const row = postRow(over.row as Record<string, unknown>);
  const deps = {
    drafts: {
      upsert: jest.fn(
        async (_ws: string, _u: string, dto: { draftId: string }) => ({
          id: dto.draftId,
          status: 'draft',
        }),
      ),
      findById: jest.fn(async (_ws: string, id: string) => {
        if (id !== POST_ID) throw new Error('not found');
        return storedDraft(over.draft as Record<string, unknown>);
      }),
    },
    scheduling: {
      schedule: jest.fn(
        async (_ws: string, _u: string, dto: ScheduleDraftDto) => ({
          postId: dto.draftId,
          scheduledAt: dto.scheduledAt,
          status: 'scheduled' as const,
        }),
      ),
      cancel: jest.fn(async () => ({ success: true as const })),
    },
    publisher: {
      publishInline: jest.fn(
        async (
          _ws: string,
          _u: string,
          input: { draftId: string; channels: unknown[] },
        ) => ({
          postId: input.draftId,
          draftStatus: 'published' as const,
          channels: input.channels,
        }),
      ),
    },
    approvals: {
      get: jest.fn(async () => approvalView()),
      setRequired: jest.fn(async () =>
        approvalView({ required: true, state: 'pending' }),
      ),
      notifySentBack: jest.fn(async () => undefined),
    },
    approvalPolicy: {
      forAuthor: jest.fn(async () => ({
        policy: over.covers ? 'members' : 'none',
        covers: over.covers === true,
      })),
    },
    posts: {
      getPost: jest.fn(async (id: string) => {
        if (id !== POST_ID && !id.match(/^[0-9a-f-]{36}$/))
          throw new Error('nf');
        return { ...row, id };
      }),
      updatePost: jest.fn(
        async (
          id: string,
          _ws: string,
          _u: string,
          dto: { scheduledAt?: Date | null },
        ) => ({
          ...row,
          id,
          status: dto.scheduledAt ? 'scheduled' : 'draft',
        }),
      ),
      deletePost: jest.fn(async () => undefined),
      publishPost: jest.fn(async (id: string) => ({
        ...row,
        id,
        status: 'published',
      })),
    },
    postDrafts: {
      duplicate: jest.fn(async () => ({
        id: '44444444-4444-4444-8444-444444444444',
        status: 'draft',
      })),
      setReady: jest.fn(async (_ws: string, id: string) => ({
        id,
        status: 'draft',
      })),
    },
    channels: {
      // Only THIS workspace's channels: 12 (X) and 15 (YouTube).
      getWorkspaceChannels: jest.fn(async () => [
        channel(12, 'twitter'),
        channel(15, 'youtube'),
        channel(20, 'slack', { category: 'integration' }),
      ]),
    },
    library: {
      findOne: jest.fn(async (_ws: string, id: string) => {
        if (id !== VIDEO_ITEM) throw new Error('not found');
        return {
          id,
          type: 'video',
          name: 'Launch clip',
          fileUrl: 'https://cdn.example.com/clip.mp4',
          width: 1080,
          height: 1920,
          duration: 12,
          fileSize: 5000,
          altText: null,
          isDeleted: false,
        };
      }),
    },
    ingest: {
      ingestRemoteUrl: jest.fn(async () => ({
        upload: {},
        libraryItem: {
          id: '55555555-5555-4555-8555-555555555555',
          type: 'video',
          name: 'attachment',
          fileUrl: 'https://r2.example.com/a.mp4',
          fileSize: 9000,
          isDeleted: false,
        },
      })),
    },
    templates: { findOne: jest.fn() },
    queue: {
      get: jest.fn(async () => ({
        timezone: TZ,
        slots: [{ weekday: 2, time: '17:00' }],
        nextFree: AT_ISO,
        top: AT_ISO,
        headroom: { limit: -1, queued: {} },
      })),
    },
    bestTimes: {
      getForWorkspace: jest.fn(async () => ({
        timezone: TZ,
        channels: [
          {
            channelId: 12,
            platform: 'twitter',
            source: 'own',
            postCount: 30,
            windowDays: 90,
            windows: [{ weekday: 2, hour: 17, multiplier: 1.8 }],
          },
        ],
      })),
    },
    workspaces: { findDetail: jest.fn(async () => ({ timezone: TZ })) },
  };
  return deps;
}

type Deps = ReturnType<typeof makeDeps>;

function gated(deps: Deps, confirmBeforeSend = true) {
  const tools = gateTools(
    createComposeTools(deps as unknown as ComposeToolDeps),
    {
      access: { assertCan: jest.fn(async () => 'MEMBER' as const) },
      confirmBeforeSend,
    },
  );
  return (name: string): AgentToolDefinition => {
    const t = tools.find((x) => x.name === name);
    if (!t) throw new Error(`no ${name}`);
    return t;
  };
}

function inner(result: unknown): Record<string, unknown> {
  const r = result as { kind?: string; data?: Record<string, unknown> };
  return r.kind === 'refs' && r.data
    ? r.data
    : (result as Record<string, unknown>);
}

function noWrites(deps: Deps) {
  expect(deps.drafts.upsert).not.toHaveBeenCalled();
  expect(deps.scheduling.schedule).not.toHaveBeenCalled();
  expect(deps.publisher.publishInline).not.toHaveBeenCalled();
  expect(deps.approvals.setRequired).not.toHaveBeenCalled();
  expect(deps.ingest.ingestRemoteUrl).not.toHaveBeenCalled();
}

describe('compose_post policy', () => {
  it('saving is R1 posts:draft; any time, queue, keep or now is R2 posts:publish (typed yes)', () => {
    const tool = createComposeTools(
      makeDeps() as unknown as ComposeToolDeps,
    )[0];
    expect(policyFor(tool.policy!, {})).toMatchObject({
      access: 'posts:draft',
      risk: 'R1',
    });
    expect(policyFor(tool.policy!, { when: 'draft' })).toMatchObject({
      risk: 'R1',
    });
    for (const when of [AT_WALL, 'queue', 'keep', 'now']) {
      const p = policyFor(tool.policy!, { when });
      expect(p).toMatchObject({
        access: 'posts:publish',
        risk: 'R2',
        bridge: 'typed-yes',
      });
      // Publishing follows the user's setting: never forced.
      expect(p.alwaysConfirm).toBeUndefined();
      expect(typeof p.confirm).toBe('function');
    }
    expect(
      composeSends({ channelTimes: [{ channelId: '12', at: AT_WALL }] }),
    ).toBe(true);
  });

  it('declares its pinned times on every branch, and keeps them in the schema', () => {
    const [compose, manage] = createComposeTools(
      makeDeps() as unknown as ComposeToolDeps,
    );
    for (const args of [{}, { when: AT_WALL }]) {
      expect(policyFor(compose.policy!, args).pinKeys).toEqual([
        'pinnedWhen',
        'pinnedChannelTimes',
      ]);
    }
    for (const action of ['reschedule', 'duplicate']) {
      expect(policyFor(manage.policy!, { action }).pinKeys).toEqual([
        'pinnedWhen',
      ]);
    }
    expect(compose.inputSchema).toHaveProperty('pinnedWhen');
    expect(compose.inputSchema).toHaveProperty('pinnedChannelTimes');
    expect(manage.inputSchema).toHaveProperty('pinnedWhen');
  });

  it('a pinned time the model passes on a draft save is dropped: still a draft', async () => {
    const deps = makeDeps();
    const result = await gated(deps)('compose_post').handler(
      { channelIds: ['12'], text: 'x', pinnedWhen: AT_ISO },
      ctx(),
    );
    expect(isConfirmCard(result)).toBe(false);
    expect(deps.drafts.upsert).toHaveBeenCalledTimes(1);
    expect(deps.scheduling.schedule).not.toHaveBeenCalled();
  });
});

describe('compose_post: save a draft', () => {
  it('says a draft is the default, and a date in the news is no posting time', () => {
    const shape = gated(makeDeps())('compose_post').inputSchema as Record<
      string,
      { description?: string; safeParse: (v: unknown) => { success: boolean } }
    >;
    expect(shape.when.description).toContain(
      'Leave out unless the user asked to schedule or publish',
    );
    expect(shape.text.description).toContain('Never invent a fact');
    for (const freq of ['daily', 'weekly', 'monthly']) {
      const repeat = { freq, interval: 1, ends: { type: 'never' } };
      expect(shape.repeat.safeParse(repeat).success).toBe(true);
    }
  });

  it('saves with no card, through the composer draft store, even with confirmation on', async () => {
    const deps = makeDeps();
    const result = await gated(
      deps,
      true,
    )('compose_post').handler(
      { channelIds: ['12'], text: 'Hello world' },
      ctx(),
    );
    expect(isConfirmCard(result)).toBe(false);
    expect(deps.drafts.upsert).toHaveBeenCalledTimes(1);
    const [ws, user, body, role] = deps.drafts.upsert.mock
      .calls[0] as unknown as [string, string, Record<string, any>, string];
    expect(ws).toBe(WS);
    expect(user).toBe('u1');
    expect(role).toBe('MEMBER');
    expect(body.base.text).toBe('Hello world');
    expect(body.channels).toEqual([
      {
        channelId: '12',
        platform: 'twitter',
        publishStatus: 'queued',
        retryCount: 0,
      },
    ]);
    expect(deps.scheduling.schedule).not.toHaveBeenCalled();
    expect(inner(result)).toMatchObject({
      kind: 'post',
      ok: true,
      action: 'drafted',
    });
  });

  it('posts real line breaks when the model escaped them twice', async () => {
    const saved = async (text: string) => {
      const deps = makeDeps();
      await gated(deps)('compose_post').handler(
        {
          channelIds: ['15'],
          text,
          perChannel: [{ platform: 'youtube', text: 'A\\nB' }],
        },
        ctx(),
      );
      return JSON.stringify(deps.drafts.upsert.mock.calls[0][2]);
    };
    const fixed = await saved('Fresh cake.\\n\\n#Cake');
    expect(fixed).toContain(JSON.stringify('Fresh cake.\n\n#Cake'));
    expect(fixed).toContain(JSON.stringify('A\nB'));
    // With a real line break in it, the two characters are meant.
    const meant = 'Use \\n for a new line.\nLike so.';
    expect(await saved(meant)).toContain(JSON.stringify(meant));
  });

  it('keeps a library video a video (media type is never forced to image)', async () => {
    const deps = makeDeps();
    await gated(deps)('compose_post').handler(
      {
        channelIds: ['15'],
        text: 'Clip',
        media: [{ libraryItemId: VIDEO_ITEM, altText: 'A clip' }],
      },
      ctx(),
    );
    const body = deps.drafts.upsert.mock.calls[0][2] as any;
    expect(body.base.mediaItems).toEqual([
      expect.objectContaining({
        type: 'video',
        url: 'https://cdn.example.com/clip.mp4',
        libraryItemId: VIDEO_ITEM,
        durationSec: 12,
        altText: 'A clip',
      }),
    ]);
  });

  it('imports a URL into the Library first, keeping its own type', async () => {
    const deps = makeDeps();
    await gated(deps)('compose_post').handler(
      {
        channelIds: ['12'],
        text: 'x',
        media: [{ url: 'https://r2.example.com/a.mp4' }],
      },
      ctx(),
    );
    expect(deps.ingest.ingestRemoteUrl).toHaveBeenCalledWith({
      workspaceId: WS,
      userId: 'u1',
      url: 'https://r2.example.com/a.mp4',
    });
    const body = deps.drafts.upsert.mock.calls[0][2] as any;
    expect(body.base.mediaItems[0].type).toBe('video');
  });

  it('refuses a channel from another workspace and writes nothing', async () => {
    const deps = makeDeps();
    const result = await gated(deps)('compose_post').handler(
      { channelIds: ['99'], text: 'x' },
      ctx(),
    );
    expect(result).toMatchObject({ kind: 'post', ok: false });
    expect((result as { message: string }).message).toMatch(
      /99 was not found in this workspace/,
    );
    expect(deps.channels.getWorkspaceChannels).toHaveBeenCalledWith(WS);
    noWrites(deps);
  });

  it('refuses a connected tool as a target', async () => {
    const deps = makeDeps();
    const result = await gated(deps)('compose_post').handler(
      { channelIds: ['20'], text: 'x' },
      ctx(),
    );
    expect(result).toMatchObject({ ok: false });
    noWrites(deps);
  });

  it('writes per-channel settings, thread, poll and first comment where the composer keeps them', async () => {
    const deps = makeDeps();
    await gated(deps)('compose_post').handler(
      {
        channelIds: ['12', '15'],
        text: 'Post one',
        thread: ['Post two'],
        firstComment: 'Link in bio',
        perChannel: [
          {
            platform: 'youtube',
            settings: { title: 'T', privacyStatus: 'unlisted' },
          },
        ],
      },
      ctx(),
    );
    const body = deps.drafts.upsert.mock.calls[0][2] as any;
    expect(body.perPlatform.twitter.platformSpecific.postType).toBe('thread');
    expect(
      body.perPlatform.twitter.platformSpecific.thread.map((p: any) => p.text),
    ).toEqual(['Post one', 'Post two']);
    expect(body.perPlatform.youtube.platformSpecific).toMatchObject({
      title: 'T',
      privacyStatus: 'unlisted',
      firstComment: 'Link in bio',
    });
    // X has no first comment in the composer.
    expect(
      body.perPlatform.twitter.platformSpecific.firstComment,
    ).toBeUndefined();
  });

  it('refuses to silently unschedule a scheduled post (no when), and moves it back on when:"draft"', async () => {
    const deps = makeDeps({
      row: { status: 'scheduled', scheduledAt: new Date(AT_ISO) },
    });
    const tool = gated(deps)('compose_post');
    const refused = await tool.handler(
      { draftId: POST_ID, text: 'edit' },
      ctx(),
    );
    expect(refused).toMatchObject({ ok: false });
    noWrites(deps);

    await tool.handler(
      { draftId: POST_ID, text: 'edit', when: 'draft' },
      ctx(),
    );
    expect(deps.scheduling.cancel).toHaveBeenCalledWith(
      WS,
      POST_ID,
      'u1',
      'MEMBER',
    );
    expect(deps.drafts.upsert).toHaveBeenCalledTimes(1);
    expect(deps.scheduling.cancel.mock.invocationCallOrder[0]).toBeLessThan(
      deps.drafts.upsert.mock.invocationCallOrder[0],
    );
  });

  it('an edit keeps the stored channels and title when not given', async () => {
    const deps = makeDeps();
    await gated(deps)('compose_post').handler(
      { draftId: POST_ID, text: 'New words' },
      ctx(),
    );
    const body = deps.drafts.upsert.mock.calls[0][2] as any;
    expect(body.draftId).toBe(POST_ID);
    expect(body.title).toBe('Stored title');
    expect(body.channels.map((c: any) => c.channelId)).toEqual(['12']);
    // Absent keeps: campaign and labels are not sent.
    expect('campaignId' in body).toBe(false);
    expect('labels' in body).toBe(false);
  });
});

describe('compose_post: schedule', () => {
  it('returns a server-built card and does nothing until the server releases it', async () => {
    const deps = makeDeps();
    const tool = gated(deps)('compose_post');
    const args = {
      channelIds: ['12'],
      text: 'Big launch today',
      media: [{ libraryItemId: VIDEO_ITEM }],
      when: AT_WALL,
    };
    const card = (await tool.handler(
      { ...args, confirmed: true },
      ctx(),
    )) as ConfirmCard;
    expect(isConfirmCard(card)).toBe(true);
    const q = card.questions[0].question;
    expect(q).toContain('twitter account (twitter)');
    expect(q).toContain('Tue, Jan 15, 5:00 PM (Asia/Karachi)');
    expect(q).toContain('"Big launch today"');
    expect(q).toContain('1 media file attached.');
    expect(card.questions[0].options[0]).toBe('Yes, schedule');
    expect(card.approval).toBe('typed-yes');
    // The approval re-runs at the instant the card named (the card's pin).
    expect(card.pendingAction).toMatchObject({
      tool: 'compose_post',
      args: { when: AT_WALL, pinnedWhen: AT_ISO },
      yesLabel: 'Yes, schedule',
    });
    expect(card.pendingAction!.args.confirmed).toBeUndefined();
    noWrites(deps);

    await tool.handler(card.pendingAction!.args, ctx({ approved: true }));
    expect(deps.scheduling.schedule).toHaveBeenCalledTimes(1);
    expect(
      (deps.scheduling.schedule.mock.calls[0][2] as ScheduleDraftDto)
        .scheduledAt,
    ).toBe(AT_ISO);
  });

  it('pins a relative time to its instant on the card', async () => {
    const deps = makeDeps();
    const card = (await gated(deps)('compose_post').handler(
      { channelIds: ['12'], text: 'x', when: 'tomorrow 09:00' },
      ctx(),
    )) as ConfirmCard;
    const pinned = card.pendingAction!.args.pinnedWhen as string;
    expect(pinned).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(new Date(pinned).getTime()).toBeGreaterThan(Date.now());
  });

  it('sends the scheduler exactly what the composer would: prepareComposerSend of the body', async () => {
    const deps = makeDeps();
    await gated(
      deps,
      false,
    )('compose_post').handler(
      {
        channelIds: ['12'],
        text: '{Hi|Hello} world',
        when: AT_WALL,
        labels: ['Launch'],
      },
      ctx(),
    );
    const [ws, user, sent, role] = deps.scheduling.schedule.mock
      .calls[0] as unknown as [string, string, ScheduleDraftDto, string];
    expect([ws, user, role]).toEqual([WS, 'u1', 'MEMBER']);
    const raw: ScheduleDraftDto = {
      draftId: sent.draftId,
      scheduledAt: AT_ISO,
      base: {
        text: '{Hi|Hello} world',
        mediaItems: [],
        hashtags: [],
        mentions: [],
      },
      perPlatform: {},
      channels: [
        {
          channelId: '12',
          platform: 'twitter',
          publishStatus: 'queued',
          retryCount: 0,
        },
      ],
      labels: ['Launch'],
    };
    expect(sent).toEqual(prepareComposerSend(raw));
    // ...and the send step really ran: the spintax is resolved for X.
    expect(sent).not.toEqual(raw);
    expect((sent.perPlatform as any).twitter.overrides.text).toBe('Hi world');
  });

  it('refuses a past or unreadable time on the card, before any write', async () => {
    const deps = makeDeps();
    const tool = gated(deps)('compose_post');
    await expect(
      tool.handler(
        { channelIds: ['12'], text: 'x', when: '2001-01-01T10:00' },
        ctx(),
      ),
    ).rejects.toThrow(/already passed/);
    await expect(
      tool.handler(
        { channelIds: ['12'], text: 'x', when: 'next tuesday-ish' },
        ctx(),
      ),
    ).rejects.toThrow(/couldn't read/);
    noWrites(deps);
  });

  it('refuses a foreign channel on the card too (no card for a post that cannot go out)', async () => {
    const deps = makeDeps();
    await expect(
      gated(deps)('compose_post').handler(
        { channelIds: ['99'], text: 'x', when: AT_WALL },
        ctx(),
      ),
    ).rejects.toThrow(/not found in this workspace/);
    noWrites(deps);
  });

  it('uses the next free queue slot', async () => {
    const deps = makeDeps();
    await gated(
      deps,
      false,
    )('compose_post').handler(
      { channelIds: ['12'], text: 'x', when: 'queue' },
      ctx(),
    );
    expect(deps.queue.get).toHaveBeenCalledWith(WS, 'u1', {
      channelIds: ['12'],
    });
    expect(
      (deps.scheduling.schedule.mock.calls[0][2] as ScheduleDraftDto)
        .scheduledAt,
    ).toBe(AT_ISO);
  });

  it('gives each channel its own time with channelTimes', async () => {
    const deps = makeDeps();
    await gated(
      deps,
      false,
    )('compose_post').handler(
      {
        channelIds: ['12', '15'],
        text: 'x',
        channelTimes: [
          { channelId: '12', at: AT_WALL },
          { channelId: '15', at: '2030-01-16T09:00' },
        ],
      },
      ctx(),
    );
    const sent = deps.scheduling.schedule.mock.calls[0][2] as ScheduleDraftDto;
    expect(sent.scheduleMode).toBe('per_channel');
    expect(sent.scheduledAt).toBe(AT_ISO);
    expect(sent.channels.map((c) => c.scheduleAt)).toEqual([
      AT_ISO,
      '2030-01-16T04:00:00.000Z',
    ]);
  });

  it('a workspace that needs approval: saves and sends for approval, never schedules', async () => {
    const deps = makeDeps({ covers: true });
    const tool = gated(deps)('compose_post');
    const args = { channelIds: ['12'], text: 'Needs a look', when: AT_WALL };
    const card = (await tool.handler(args, ctx())) as ConfirmCard;
    expect(card.questions[0].question).toMatch(/needs approval/);
    expect(card.questions[0].options[0]).toBe('Yes, send for approval');
    noWrites(deps);

    const result = await tool.handler(
      card.pendingAction!.args,
      ctx({ approved: true }),
    );
    expect(deps.scheduling.schedule).not.toHaveBeenCalled();
    expect(deps.drafts.upsert).toHaveBeenCalledTimes(1);
    const saved = deps.drafts.upsert.mock.calls[0][2] as any;
    // The time rides on the draft, so the approval schedules it.
    expect(saved.schedule).toEqual({
      mode: 'all_same_time',
      scheduleAt: AT_ISO,
    });
    expect(deps.approvals.setRequired).toHaveBeenCalledWith(
      WS,
      saved.draftId,
      'u1',
      'MEMBER',
      true,
    );
    expect(
      deps.approvals.setRequired.mock.invocationCallOrder[0],
    ).toBeGreaterThan(deps.drafts.upsert.mock.invocationCallOrder[0]);
    expect(inner(result)).toMatchObject({
      ok: true,
      action: 'approval_requested',
    });
  });

  it('the owner is never sent for approval', async () => {
    const deps = makeDeps({ covers: false });
    await gated(
      deps,
      false,
    )('compose_post').handler(
      { channelIds: ['12'], text: 'x', when: AT_WALL },
      ctx({ role: 'OWNER' }),
    );
    expect(deps.scheduling.schedule).toHaveBeenCalledTimes(1);
    expect(deps.approvals.setRequired).not.toHaveBeenCalled();
  });

  it('an approver on a pending post is told to approve it, and nothing is sent', async () => {
    const deps = makeDeps();
    deps.approvals.get.mockResolvedValue(
      approvalView({ required: true, state: 'pending', canApprove: true }),
    );
    const result = await gated(
      deps,
      false,
    )('compose_post').handler(
      { draftId: POST_ID, when: AT_WALL },
      ctx({ role: 'ADMIN' }),
    );
    expect(result).toMatchObject({ ok: false });
    noWrites(deps);
  });

  it('tells the approvers when the scheduler sent an edit back', async () => {
    const deps = makeDeps({
      row: { status: 'scheduled', scheduledAt: new Date(AT_ISO) },
    });
    deps.scheduling.schedule.mockResolvedValue({
      postId: POST_ID,
      scheduledAt: AT_ISO,
      status: 'draft',
      movedToDrafts: true,
      approvalRequested: true,
      notifyApprovers: true,
    } as never);
    const result = await gated(
      deps,
      false,
    )('compose_post').handler(
      { draftId: POST_ID, text: 'edited', when: 'keep' },
      ctx(),
    );
    expect(deps.approvals.notifySentBack).toHaveBeenCalledWith(WS, POST_ID);
    expect(inner(result)).toMatchObject({ action: 'approval_requested' });
  });

  it('surfaces a scheduler refusal as a readable failure', async () => {
    const deps = makeDeps();
    deps.scheduling.schedule.mockRejectedValue(
      new BadRequestException('Queue is full for X'),
    );
    const result = await gated(
      deps,
      false,
    )('compose_post').handler(
      { channelIds: ['12'], text: 'x', when: AT_WALL },
      ctx(),
    );
    expect(result).toEqual({
      kind: 'post',
      ok: false,
      message: 'Queue is full for X',
    });
  });
});

describe('compose_post: publish now', () => {
  it('publishes through the composer with the prepared payload', async () => {
    const deps = makeDeps();
    const tool = gated(deps)('compose_post');
    const card = (await tool.handler(
      { channelIds: ['12'], text: '{A|B}', when: 'now' },
      ctx(),
    )) as ConfirmCard;
    expect(card.questions[0].question).toMatch(
      /^Publish this post now to twitter account \(twitter\)\?/,
    );
    expect(card.questions[0].options[0]).toBe('Yes, publish');
    expect(deps.publisher.publishInline).not.toHaveBeenCalled();

    const result = await tool.handler(
      card.pendingAction!.args,
      ctx({ approved: true }),
    );
    const input = deps.publisher.publishInline.mock.calls[0][2] as any;
    expect(input.schedule).toEqual({ mode: 'now' });
    expect(input.perPlatform.twitter.overrides.text).toBe('A');
    expect(inner(result)).toMatchObject({ action: 'published' });
  });
});

describe('manage_post', () => {
  it('maps each action to its REST route policy', () => {
    expect(managePolicy({ action: 'reschedule' })).toMatchObject({
      access: 'posts:publish',
      risk: 'R2',
      bridge: 'typed-yes',
    });
    expect(managePolicy({ action: 'schedule' }).risk).toBe('R2');
    expect(managePolicy({ action: 'retry' }).risk).toBe('R2');
    expect(managePolicy({ action: 'delete' })).toEqual({
      access: 'posts:draft',
      risk: 'R2',
      alwaysConfirm: true,
      bridge: 'web-only',
    });
    for (const action of ['unschedule', 'duplicate', 'mark_ready']) {
      expect(managePolicy({ action })).toEqual({
        access: 'posts:draft',
        risk: 'R1',
      });
    }
  });

  it('delete always shows a card, even with confirmation off, and only then deletes (with the role)', async () => {
    const deps = makeDeps();
    const tool = gated(deps, false)('manage_post');
    const card = (await tool.handler(
      { action: 'delete', postId: POST_ID },
      ctx(),
    )) as ConfirmCard;
    expect(isConfirmCard(card)).toBe(true);
    expect(card.alwaysConfirm).toBe(true);
    expect(card.approval).toBe('web-only');
    expect(card.questions[0].question).toContain('"Stored caption"');
    expect(deps.posts.deletePost).not.toHaveBeenCalled();

    await tool.handler(
      { action: 'delete', postId: POST_ID },
      ctx({ approved: true }),
    );
    expect(deps.posts.deletePost).toHaveBeenCalledWith(
      POST_ID,
      WS,
      'u1',
      'MEMBER',
    );
  });

  it('reschedule cards with the new time, then moves the post the Planner way', async () => {
    const deps = makeDeps({
      row: {
        status: 'scheduled',
        scheduledAt: new Date('2030-01-10T10:00:00Z'),
      },
    });
    const tool = gated(deps)('manage_post');
    const card = (await tool.handler(
      { action: 'reschedule', postId: POST_ID, when: AT_WALL },
      ctx(),
    )) as ConfirmCard;
    expect(card.questions[0].question).toContain(
      'Tue, Jan 15, 5:00 PM (Asia/Karachi)',
    );
    expect(deps.posts.updatePost).not.toHaveBeenCalled();
    await tool.handler(card.pendingAction!.args, ctx({ approved: true }));
    expect(deps.posts.updatePost).toHaveBeenCalledWith(
      POST_ID,
      WS,
      'u1',
      { scheduledAt: new Date(AT_ISO) },
      'MEMBER',
    );
  });

  it('unschedule runs at once (R1) through the Planner route', async () => {
    const deps = makeDeps({ row: { status: 'scheduled' } });
    const result = await gated(deps)('manage_post').handler(
      { action: 'unschedule', postId: POST_ID },
      ctx(),
    );
    expect(isConfirmCard(result)).toBe(false);
    expect(deps.posts.updatePost).toHaveBeenCalledWith(
      POST_ID,
      WS,
      'u1',
      { scheduledAt: null },
      'MEMBER',
    );
  });

  it('retry only a failed post', async () => {
    const deps = makeDeps();
    const result = await gated(
      deps,
      false,
    )('manage_post').handler({ action: 'retry', postId: POST_ID }, ctx());
    expect(result).toMatchObject({ ok: false });
    expect(deps.posts.publishPost).not.toHaveBeenCalled();
  });

  it('duplicate and mark_ready use PostDraftsService', async () => {
    const deps = makeDeps();
    const tool = gated(deps)('manage_post');
    await tool.handler({ action: 'duplicate', postId: POST_ID }, ctx());
    expect(deps.postDrafts.duplicate).toHaveBeenCalledWith(WS, POST_ID, 'u1');
    await tool.handler(
      { action: 'mark_ready', postId: POST_ID, ready: false },
      ctx(),
    );
    expect(deps.postDrafts.setReady).toHaveBeenCalledWith(
      WS,
      POST_ID,
      'u1',
      'MEMBER',
      false,
    );
  });

  it('a post outside the workspace is not found', async () => {
    const deps = makeDeps();
    deps.posts.getPost.mockRejectedValue(new Error('nf'));
    const result = await gated(deps)('manage_post').handler(
      { action: 'duplicate', postId: POST_ID },
      ctx(),
    );
    expect(result).toMatchObject({ ok: false });
    expect(deps.postDrafts.duplicate).not.toHaveBeenCalled();
  });
});

describe('get_posting_slots', () => {
  it('returns the queue and best times in the workspace zone', async () => {
    const deps = makeDeps();
    const result = (await gated(deps)('get_posting_slots').handler(
      { channelIds: ['12'] },
      ctx(),
    )) as any;
    expect(result.queue.nextFreeLabel).toBe('Tue, Jan 15, 5:00 PM');
    expect(result.queue.slots).toEqual([{ weekday: 'Tuesday', time: '17:00' }]);
    expect(result.bestTimes[0].times[0]).toEqual({
      label: 'Tuesday 5 PM',
      multiplier: 1.8,
    });
  });
});
