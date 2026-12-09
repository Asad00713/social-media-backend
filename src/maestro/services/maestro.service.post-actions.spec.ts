import { NotFoundException } from '@nestjs/common';
import {
  roleCan,
  type Capability,
  type WorkspaceRole,
} from '../../workspace-members/role-capabilities';
import { MaestroService } from './maestro.service';
import type { AgentEvent } from '../maestro.types';

/**
 * The post preview card's buttons (Save / Schedule / Publish) and the confirm
 * cards they raise.
 *
 * The invariants under test are about what is WRITTEN, not which mock was
 * called: a click must never create a post the user has not committed, one
 * preview must never become two posts, a scheduled post must go out at the
 * time on the card, and the card's Publish must reach the public internet only
 * through publish_post's own confirm card.
 *
 * The conversation store and the post service are small in-memory fakes, so a
 * card persisted by one request is what the next request reads back.
 */

const CONVERSATION_ID = 'conv-1';
const USER_ID = 'user-1';
const WORKSPACE_ID = 'ws-1';
const PREVIEW_ID = 'prev-1';
/** The model's own text. If it ever appears, the model was consulted. */
const MODEL_TEXT = 'MODEL RAN';
const PICKED = '2031-05-01T08:15:00.000Z';

type Emitted = { event: string; data: Record<string, unknown> };
type Meta = Record<string, unknown> | null;
interface Msg {
  id: string;
  role: string;
  content: string | null;
  metadata: Meta;
}

interface PostRowFake {
  id: string;
  workspaceId: string;
  status: string;
  content: string;
  mediaItems: unknown[];
  targets: { channelId: string; platform: string; status: string }[];
  platformContent: Record<string, unknown>;
  scheduledAt: Date | null;
  publishedAt: Date | null;
}

function previewMeta(over: Record<string, unknown> = {}) {
  return {
    intent: 'draft',
    proposal: {
      content: 'Autumn drop is live',
      channelIds: ['1'],
      mediaUrls: ['https://cdn.test/1.jpg'],
      scheduledAt: null,
    },
    scheduledAtLabel: null,
    timeZone: 'UTC',
    channels: [
      {
        id: '1',
        platform: 'instagram',
        name: 'Acme',
        username: null,
        avatarUrl: null,
      },
    ],
    ...over,
  };
}

function previewMessage(meta: Record<string, unknown> = {}): Msg {
  return {
    id: PREVIEW_ID,
    role: 'assistant',
    content: 'Here is a draft.',
    metadata: { maestroPostPreview: previewMeta(), ...meta },
  };
}

function makeHarness(
  opts: {
    messages?: Msg[];
    role?: 'viewer' | 'member';
    events?: AgentEvent[];
  } = {},
) {
  const messages: Msg[] = opts.messages ?? [previewMessage()];
  let seq = 0;
  const conversations = {
    findById: jest.fn().mockResolvedValue({
      id: CONVERSATION_ID,
      userId: USER_ID,
      workspaceId: WORKSPACE_ID,
      title: 'Existing title',
    }),
    addMessage: jest.fn(
      (_c: string, role: string, content: string | null, metadata?: Meta) => {
        const msg = {
          id: `m-${++seq}`,
          role,
          content,
          metadata: metadata ?? null,
        };
        messages.push(msg);
        return Promise.resolve({ id: msg.id });
      },
    ),
    getRecentMessages: jest.fn(() => Promise.resolve([...messages])),
    setMessageMetadata: jest.fn((id: string, metadata: Meta) => {
      const m = messages.find((x) => x.id === id);
      if (m) m.metadata = metadata;
      return Promise.resolve();
    }),
    claimMessageMetadataKey: jest.fn(
      (id: string, key: string, value: Record<string, unknown>) => {
        const m = messages.find((x) => x.id === id);
        if (!m || (m.metadata ?? {})[key] != null) {
          return Promise.resolve(false);
        }
        m.metadata = { ...(m.metadata ?? {}), [key]: value };
        return Promise.resolve(true);
      },
    ),
    setMessageMetadataKey: jest.fn(
      (id: string, key: string, value: Record<string, unknown> | null) => {
        const m = messages.find((x) => x.id === id);
        if (m) {
          const next = { ...(m.metadata ?? {}) };
          if (value === null) delete next[key];
          else next[key] = value;
          m.metadata = next;
        }
        return Promise.resolve();
      },
    ),
    updateMessage: jest.fn(
      (id: string, fields: { content?: string | null; metadata?: Meta }) => {
        const m = messages.find((x) => x.id === id);
        if (m) {
          if ('content' in fields) m.content = fields.content ?? null;
          if ('metadata' in fields) m.metadata = fields.metadata ?? null;
        }
        return Promise.resolve();
      },
    ),
    deleteMessage: jest.fn(() => Promise.resolve()),
    updateTitle: jest.fn(() => Promise.resolve()),
  };

  // Posts: what was WRITTEN is `rows`; what went PUBLIC is `published`.
  const rows: PostRowFake[] = [];
  const published: string[] = [];
  let postSeq = 0;
  const posts = {
    createPost: jest.fn(
      (
        workspaceId: string,
        _userId: string,
        dto: {
          content: string;
          targetChannelIds: string[];
          mediaItems: unknown[];
          scheduledAt?: Date;
        },
      ) => {
        const row: PostRowFake = {
          id: `post-${++postSeq}`,
          workspaceId,
          status: dto.scheduledAt ? 'scheduled' : 'draft',
          content: dto.content,
          mediaItems: dto.mediaItems,
          targets: dto.targetChannelIds.map((id) => ({
            channelId: id,
            platform: 'instagram',
            status: 'draft',
          })),
          platformContent: {},
          scheduledAt: dto.scheduledAt ?? null,
          publishedAt: null,
        };
        rows.push(row);
        return Promise.resolve(row);
      },
    ),
    getPost: jest.fn((id: string, workspaceId: string) => {
      const row = rows.find(
        (r) => r.id === id && r.workspaceId === workspaceId,
      );
      return row
        ? Promise.resolve(row)
        : Promise.reject(new NotFoundException('Post not found'));
    }),
    publishPost: jest.fn((id: string) => {
      const row = rows.find((r) => r.id === id)!;
      published.push(id);
      row.status = 'published';
      row.targets = row.targets.map((t) => ({ ...t, status: 'published' }));
      return Promise.resolve(row);
    }),
  };
  const channels = {
    getWorkspaceChannels: jest.fn().mockResolvedValue([
      {
        id: 1,
        platform: 'instagram',
        displayName: 'Acme',
        accountName: 'acme',
        username: null,
        profilePictureUrl: null,
        connectionStatus: 'connected',
        isActive: true,
        category: 'social',
      },
    ]),
  };

  const runtime = {
    run: () =>
      // eslint-disable-next-line @typescript-eslint/require-await -- scripted events
      (async function* () {
        for (const ev of opts.events ?? [
          { type: 'text_delta', text: MODEL_TEXT } as AgentEvent,
          {
            type: 'done',
            usage: { inputTokens: 10, outputTokens: 10, costUsd: 0 },
          } as AgentEvent,
        ])
          yield ev;
      })(),
  };
  const heldRole: WorkspaceRole = opts.role === 'viewer' ? 'GUEST' : 'MEMBER';
  const access = {
    assertCan: jest.fn((_ws: string, _u: string, cap: Capability) =>
      roleCan(heldRole, cap)
        ? Promise.resolve(heldRole)
        : Promise.reject(new NotFoundException('Not found')),
    ),
  };
  const stub = {} as never;
  const service = new MaestroService(
    { forKind: () => runtime } as never,
    conversations as never,
    { getMaestroTone: jest.fn().mockResolvedValue('professional') } as never,
    {
      findDetail: jest
        .fn()
        .mockResolvedValue({ id: WORKSPACE_ID, timezone: 'UTC' }),
    } as never,
    {
      checkBudget: jest.fn().mockResolvedValue({ exceeded: false }),
      recordUsage: jest.fn().mockResolvedValue(undefined),
    } as never,
    { isReady: () => false } as never,
    stub, // pexels
    stub, // unsplash
    stub, // tavily
    stub, // discord
    stub, // slack
    posts as never,
    stub, // inbox
    stub, // conversationPresenter
    stub, // conversationList
    stub, // conversationDetail
    stub, // r2
    { getDecryptedKey: jest.fn().mockResolvedValue(null) } as never,
    channels as never,
    stub, // campaigns
    stub, // libraryItems
    stub, // libraryTemplates
    stub, // librarySnippets
    stub, // libraryLinks
    stub, // libraryCategories
    stub, // scheduledMessages
    stub, // drips
    { getRole: jest.fn().mockResolvedValue(heldRole) } as never,
    access as never,
  );
  jest
    .spyOn(service, 'getUsage')
    .mockResolvedValue({ used: 10, limit: 1000 } as never);

  return { service, messages, rows, published, posts, conversations };
}

type H = ReturnType<typeof makeHarness>;

async function send(
  h: H,
  extra: {
    postAction?: {
      messageId: string;
      action: 'save' | 'schedule' | 'publish';
      scheduledAt?: string;
    };
    approval?: { messageId: string; option: string };
    confirmBeforeSend?: boolean;
  },
): Promise<Emitted[]> {
  const out: Emitted[] = [];
  for await (const ev of h.service.streamMessage(
    {
      conversationId: CONVERSATION_ID,
      userId: USER_ID,
      message: 'clicked',
      ...extra,
    },
    new AbortController().signal,
  ))
    out.push(ev as Emitted);
  return out;
}

function text(events: Emitted[]): string {
  return events
    .filter((e) => e.event === 'message_stream')
    .map((e) => e.data.token as string)
    .join('');
}

function meta(h: H, id: string): Record<string, unknown> {
  return h.messages.find((m) => m.id === id)?.metadata ?? {};
}

/** The newest assistant message — the card a click just raised. */
function lastAssistant(h: H): Msg {
  return [...h.messages].reverse().find((m) => m.role === 'assistant')!;
}

function pendingOf(m: Msg) {
  return (
    m.metadata?.maestroQuestion as
      | {
          pendingAction?: {
            tool: string;
            args: Record<string, unknown>;
            yesLabel: string;
          };
        }
      | undefined
  )?.pendingAction;
}

describe('MaestroService — post preview card actions', () => {
  describe('Save', () => {
    it('writes one DRAFT, without the model, and cites it', async () => {
      const h = makeHarness();
      const events = await send(h, {
        postAction: { messageId: PREVIEW_ID, action: 'save' },
      });

      expect(h.rows).toHaveLength(1);
      expect(h.rows[0]).toEqual(
        expect.objectContaining({
          status: 'draft',
          scheduledAt: null,
          content: 'Autumn drop is live',
        }),
      );
      expect(h.published).toEqual([]);
      expect(text(events)).not.toContain(MODEL_TEXT);
      expect(text(events)).toContain('[[ref:post-1]]');
      // The preview records what it became, so the card can show it on reload.
      expect(meta(h, PREVIEW_ID).maestroPostCommit).toEqual(
        expect.objectContaining({ action: 'save', postId: 'post-1' }),
      );
      // The chip survives a reload.
      expect(lastAssistant(h).metadata?.maestroRefs).toEqual([
        expect.objectContaining({ id: 'post-1' }),
      ]);
    });

    it('one preview never becomes two posts', async () => {
      const h = makeHarness();
      await send(h, { postAction: { messageId: PREVIEW_ID, action: 'save' } });
      await send(h, { postAction: { messageId: PREVIEW_ID, action: 'save' } });
      await send(h, {
        postAction: {
          messageId: PREVIEW_ID,
          action: 'schedule',
          scheduledAt: PICKED,
        },
        confirmBeforeSend: false,
      });
      expect(h.rows).toHaveLength(1);
    });

    // Two clicks racing: both read "not used yet", only one wins the claim.
    it('the loser of a race for the preview writes nothing', async () => {
      const h = makeHarness();
      h.conversations.claimMessageMetadataKey.mockResolvedValueOnce(false);
      const events = await send(h, {
        postAction: { messageId: PREVIEW_ID, action: 'publish' },
      });
      expect(h.rows).toHaveLength(0);
      expect(h.published).toEqual([]);
      expect(text(events)).toMatch(/already used/i);
    });

    it('a viewer is refused before anything is written', async () => {
      const h = makeHarness({ role: 'viewer' });
      const events = await send(h, {
        postAction: { messageId: PREVIEW_ID, action: 'save' },
      });
      expect(events.map((e) => e.event)).toEqual(['error']);
      expect(h.rows).toHaveLength(0);
    });

    it('a message that is not a preview writes nothing and does not run the model', async () => {
      const h = makeHarness({
        messages: [
          { id: 'plain', role: 'assistant', content: 'hi', metadata: null },
        ],
      });
      const events = await send(h, {
        postAction: { messageId: 'plain', action: 'publish' },
      });
      expect(h.rows).toHaveLength(0);
      expect(text(events)).not.toContain(MODEL_TEXT);
      expect(text(events)).toMatch(/no longer available/i);
    });

    // Stored metadata is untrusted: a tampered proposal is re-validated by the
    // tool's own schema and refused.
    it('refuses a tampered stored proposal', async () => {
      const h = makeHarness({
        messages: [
          {
            id: PREVIEW_ID,
            role: 'assistant',
            content: null,
            metadata: {
              maestroPostPreview: previewMeta({
                proposal: {
                  content: 'x',
                  channelIds: { $ne: null },
                  mediaUrls: [],
                  scheduledAt: null,
                },
              }),
            },
          },
        ],
      });
      await send(h, { postAction: { messageId: PREVIEW_ID, action: 'save' } });
      expect(h.rows).toHaveLength(0);
    });
  });

  describe('Schedule', () => {
    it('with confirm ON, the click writes NOTHING and raises one confirm card at the picked time', async () => {
      const h = makeHarness();
      const events = await send(h, {
        postAction: {
          messageId: PREVIEW_ID,
          action: 'schedule',
          scheduledAt: PICKED,
        },
      });

      expect(h.rows).toHaveLength(0);
      expect(text(events)).not.toContain(MODEL_TEXT);
      const card = lastAssistant(h);
      expect(pendingOf(card)).toEqual(
        expect.objectContaining({
          tool: 'schedule_post',
          yesLabel: 'Yes, schedule',
        }),
      );
      expect(pendingOf(card)!.args.scheduledAt).toBe(PICKED);
      expect(card.metadata?.maestroPostPreviewSource).toBe(PREVIEW_ID);
      // No second preview card: the one being clicked is the preview.
      expect(card.metadata?.maestroPostPreview).toBeUndefined();
      const results = events.filter((e) => e.event === 'tool_result');
      expect(JSON.stringify(results)).not.toContain('postPreview');
      // Nothing claimed yet — the user can still cancel and pick again.
      expect(meta(h, PREVIEW_ID).maestroPostCommit).toBeUndefined();
    });

    it('approving that card schedules at exactly the picked instant, once', async () => {
      const h = makeHarness();
      await send(h, {
        postAction: {
          messageId: PREVIEW_ID,
          action: 'schedule',
          scheduledAt: PICKED,
        },
      });
      const card = lastAssistant(h);

      const events = await send(h, {
        approval: { messageId: card.id, option: 'Yes, schedule' },
      });

      expect(h.rows).toHaveLength(1);
      expect(h.rows[0].status).toBe('scheduled');
      expect(h.rows[0].scheduledAt?.toISOString()).toBe(PICKED);
      expect(h.published).toEqual([]);
      expect(text(events)).toContain('[[ref:post-1]]');
      expect(meta(h, PREVIEW_ID).maestroPostCommit).toEqual(
        expect.objectContaining({ action: 'schedule', postId: 'post-1' }),
      );
    });

    it('two confirm cards from one preview still make only one post', async () => {
      const h = makeHarness();
      await send(h, {
        postAction: {
          messageId: PREVIEW_ID,
          action: 'schedule',
          scheduledAt: PICKED,
        },
      });
      const first = lastAssistant(h);
      await send(h, {
        postAction: {
          messageId: PREVIEW_ID,
          action: 'schedule',
          scheduledAt: '2031-06-01T08:15:00.000Z',
        },
      });
      const second = lastAssistant(h);
      expect(second.id).not.toBe(first.id);

      await send(h, {
        approval: { messageId: first.id, option: 'Yes, schedule' },
      });
      const events = await send(h, {
        approval: { messageId: second.id, option: 'Yes, schedule' },
      });

      expect(h.rows).toHaveLength(1);
      expect(text(events)).toMatch(/already used/i);
    });

    it('with confirm OFF, the click itself schedules at the picked time', async () => {
      const h = makeHarness();
      await send(h, {
        postAction: {
          messageId: PREVIEW_ID,
          action: 'schedule',
          scheduledAt: PICKED,
        },
        confirmBeforeSend: false,
      });
      expect(h.rows).toHaveLength(1);
      expect(h.rows[0].scheduledAt?.toISOString()).toBe(PICKED);
    });

    it('a past time writes nothing and leaves the preview usable', async () => {
      const h = makeHarness();
      const events = await send(h, {
        postAction: {
          messageId: PREVIEW_ID,
          action: 'schedule',
          scheduledAt: '2001-01-01T00:00:00.000Z',
        },
        confirmBeforeSend: false,
      });
      expect(h.rows).toHaveLength(0);
      expect(text(events)).toMatch(/already passed/i);
      expect(meta(h, PREVIEW_ID).maestroPostCommit).toBeUndefined();

      await send(h, { postAction: { messageId: PREVIEW_ID, action: 'save' } });
      expect(h.rows).toHaveLength(1);
    });

    it('a time picked on the card wins over the one the model stated', async () => {
      const h = makeHarness({
        messages: [
          previewMessage({
            maestroPostPreview: previewMeta({
              intent: 'schedule',
              proposal: {
                content: 'Autumn drop is live',
                channelIds: ['1'],
                mediaUrls: [],
                scheduledAt: '2031-04-01T10:00:00.000Z',
              },
            }),
          }),
        ],
      });
      await send(h, {
        postAction: {
          messageId: PREVIEW_ID,
          action: 'schedule',
          scheduledAt: PICKED,
        },
      });
      expect(pendingOf(lastAssistant(h))!.args.scheduledAt).toBe(PICKED);
    });

    it('a time the model stated is used when the click names none', async () => {
      const h = makeHarness({
        messages: [
          previewMessage({
            maestroPostPreview: previewMeta({
              intent: 'schedule',
              proposal: {
                content: 'Autumn drop is live',
                channelIds: ['1'],
                mediaUrls: [],
                scheduledAt: PICKED,
              },
            }),
          }),
        ],
      });
      await send(h, {
        postAction: { messageId: PREVIEW_ID, action: 'schedule' },
        confirmBeforeSend: false,
      });
      expect(h.rows[0].scheduledAt?.toISOString()).toBe(PICKED);
    });

    // The spoken path: the model's own confirm card and the preview share a
    // message. A different time picked on the card closes the old card, so
    // the two cannot both schedule.
    it("a picked time closes the model's own confirm card", async () => {
      const h = makeHarness({
        messages: [
          previewMessage({
            maestroQuestion: {
              questions: [
                {
                  header: 'Confirm',
                  question: 'Schedule?',
                  options: ['Yes, schedule', 'No, cancel'],
                  multiSelect: false,
                },
              ],
              pendingAction: {
                tool: 'schedule_post',
                args: {
                  content: 'Autumn drop is live',
                  channelIds: ['1'],
                  mediaUrls: [],
                  scheduledAt: '2031-04-01T10:00:00.000Z',
                },
                yesLabel: 'Yes, schedule',
              },
            },
          }),
        ],
      });

      await send(h, {
        postAction: {
          messageId: PREVIEW_ID,
          action: 'schedule',
          scheduledAt: PICKED,
        },
      });
      expect(meta(h, PREVIEW_ID).maestroResolved).toEqual(
        expect.objectContaining({ approved: false }),
      );
      const card = lastAssistant(h);
      await send(h, {
        approval: { messageId: card.id, option: 'Yes, schedule' },
      });
      // The stale card is refused (falls through to an ordinary turn).
      await send(h, {
        approval: { messageId: PREVIEW_ID, option: 'Yes, schedule' },
      });
      expect(h.rows).toHaveLength(1);
      expect(h.rows[0].scheduledAt?.toISOString()).toBe(PICKED);
    });

    it("approving the model's own card claims the preview it rode on", async () => {
      const h = makeHarness({
        messages: [
          previewMessage({
            maestroQuestion: {
              questions: [],
              pendingAction: {
                tool: 'schedule_post',
                args: {
                  content: 'Autumn drop is live',
                  channelIds: ['1'],
                  mediaUrls: [],
                  scheduledAt: PICKED,
                },
                yesLabel: 'Yes, schedule',
              },
            },
          }),
        ],
      });
      await send(h, {
        approval: { messageId: PREVIEW_ID, option: 'Yes, schedule' },
      });
      expect(h.rows).toHaveLength(1);
      expect(meta(h, PREVIEW_ID).maestroPostCommit).toEqual(
        expect.objectContaining({ postId: 'post-1' }),
      );
      expect(meta(h, PREVIEW_ID).maestroResolved).toEqual(
        expect.objectContaining({ approved: true }),
      );

      await send(h, { postAction: { messageId: PREVIEW_ID, action: 'save' } });
      expect(h.rows).toHaveLength(1);
    });
  });

  describe('Publish', () => {
    it("goes through publish_post's own confirm card — nothing goes public on the click", async () => {
      const h = makeHarness();
      const events = await send(h, {
        postAction: { messageId: PREVIEW_ID, action: 'publish' },
      });

      // A draft exists so there is something to publish…
      expect(h.rows).toHaveLength(1);
      expect(h.rows[0].status).toBe('draft');
      // …but nothing reached a platform.
      expect(h.published).toEqual([]);
      expect(h.posts.publishPost).not.toHaveBeenCalled();
      const card = lastAssistant(h);
      expect(pendingOf(card)).toEqual({
        tool: 'publish_post',
        args: { postId: 'post-1' },
        yesLabel: 'Yes, publish',
      });
      expect(text(events)).toContain('[[ref:post-1]]');
    });

    it('approving that card publishes through the ordinary approval path', async () => {
      const h = makeHarness();
      await send(h, {
        postAction: { messageId: PREVIEW_ID, action: 'publish' },
      });
      const card = lastAssistant(h);
      const events = await send(h, {
        approval: { messageId: card.id, option: 'Yes, publish' },
      });
      expect(h.published).toEqual(['post-1']);
      expect(text(events)).toContain('Published [[ref:post-1]]');
    });

    it('cancelling publishes nothing', async () => {
      const h = makeHarness();
      await send(h, {
        postAction: { messageId: PREVIEW_ID, action: 'publish' },
      });
      const card = lastAssistant(h);
      await send(h, {
        approval: { messageId: card.id, option: 'No, cancel' },
      });
      expect(h.published).toEqual([]);
    });
  });

  describe('model turns', () => {
    it('persists a preview the model produced, even with no prose', async () => {
      const preview = {
        kind: 'post_preview',
        ok: true,
        ...previewMeta(),
        instruction: 'stop',
      };
      const h = makeHarness({
        messages: [],
        events: [
          {
            type: 'tool_result',
            id: 't1',
            name: 'create_post',
            output: [{ type: 'text', text: JSON.stringify(preview) }],
            isError: false,
          } as AgentEvent,
          {
            type: 'done',
            usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          } as AgentEvent,
        ],
      });
      await send(h, {});
      const stored = lastAssistant(h).metadata?.maestroPostPreview;
      // Stored as the card, without the model's instruction riding along.
      expect(stored).toEqual(previewMeta());
    });

    it('persists the preview riding on a schedule_post confirm card', async () => {
      const card = {
        kind: 'question',
        shown: true,
        questions: [
          {
            header: 'Confirm',
            question: 'Schedule?',
            options: ['Yes, schedule', 'No, cancel'],
            multiSelect: false,
          },
        ],
        instruction: 'stop',
        pendingAction: {
          tool: 'schedule_post',
          args: { content: 'x', channelIds: ['1'], scheduledAt: PICKED },
          yesLabel: 'Yes, schedule',
        },
        postPreview: previewMeta({ intent: 'schedule' }),
      };
      const h = makeHarness({
        messages: [],
        events: [
          {
            type: 'tool_result',
            id: 't1',
            name: 'schedule_post',
            output: [{ type: 'text', text: JSON.stringify(card) }],
            isError: false,
          } as AgentEvent,
          {
            type: 'done',
            usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
          } as AgentEvent,
        ],
      });
      await send(h, {});
      const saved = lastAssistant(h).metadata!;
      expect(saved.maestroPostPreview).toEqual(
        previewMeta({ intent: 'schedule' }),
      );
      expect(pendingOf(lastAssistant(h))?.tool).toBe('schedule_post');
    });
  });
});
