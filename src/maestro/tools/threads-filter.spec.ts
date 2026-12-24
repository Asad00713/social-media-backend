import type {
  ConversationDetail,
  ConversationRow,
} from '../../inbox/conversations/dto/contract';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { createInboxTools, type InboxToolDeps } from './inbox.tools';
import {
  THREADS_CONVERSATION_LABEL,
  THREADS_WITHHELD_NOTE,
  isThreadsOrUnknown,
  withoutThreadsAnalytics,
} from './threads-filter';

const CTX: ToolContext = { userId: 'u1', workspaceId: 'ws-1' };
const ID = '11111111-1111-4111-8111-111111111111';

/** Words only a Threads user wrote: none may appear in a tool result. */
const SECRET_WORDS = ['Zelda Quinn', 'zelda.q', 'buy my course now'];

function row(over: Partial<ConversationRow> = {}): ConversationRow {
  return {
    id: ID,
    kind: 'comment',
    threadKey: '3:t-1',
    channelId: 3,
    channelLabel: 'Brand Threads',
    platform: 'threads',
    status: 'open',
    title: 'Zelda Quinn',
    avatarUrl: 'https://cdn.example/zelda.jpg',
    thumbnailUrl: null,
    snippet: {
      authorLabel: 'Zelda Quinn',
      text: 'buy my course now',
      fromMe: false,
    },
    unreadCount: 2,
    lastMessageAt: '2026-12-20T12:00:00.000Z',
    assignee: null,
    assignedBy: null,
    assignedAt: null,
    laterUntil: null,
    laterUntilReply: false,
    doneBy: null,
    doneAt: null,
    doneVia: null,
    replyWindow: { closesAt: null, state: 'open' },
    scheduled: null,
    contentRedacted: false,
    ...over,
  } as ConversationRow;
}

function detailOf(r: ConversationRow): ConversationDetail {
  return {
    row: r,
    participant: null,
    post: { caption: 'Our launch post' },
    mention: { text: 'buy my course now' },
    channelChat: null,
    comments: [
      {
        author: {
          handle: 'zelda.q',
          displayName: 'Zelda Quinn',
          avatarUrl: null,
        },
        text: 'buy my course now',
        at: '2026-12-20T12:00:00.000Z',
        fromMe: false,
        replies: [],
      },
    ],
    timeline: [],
    latestSendLaterAt: null,
    canSendLater: true,
  } as unknown as ConversationDetail;
}

function tools(rows: ConversationRow[]): Record<string, AgentToolDefinition> {
  const deps = {
    presenter: { counts: jest.fn() },
    list: {
      list: jest.fn(async () => ({
        rows,
        nextCursor: null,
        total: rows.length,
      })),
    },
    detail: {
      getDetail: jest.fn(async () => detailOf(rows[0])),
      getDetailByKey: jest.fn(async () => detailOf(rows[0])),
    },
  } as unknown as InboxToolDeps;
  return Object.fromEntries(createInboxTools(deps).map((t) => [t.name, t]));
}

function expectNoThreadsContent(out: unknown) {
  const text = JSON.stringify(out);
  for (const w of SECRET_WORDS) expect(text).not.toContain(w);
}

describe('isThreadsOrUnknown', () => {
  it.each([
    'threads',
    'Threads',
    ' THREADS ',
    '',
    'myspace',
    undefined,
    null,
    7,
  ])('%p is withheld', (p) => expect(isThreadsOrUnknown(p)).toBe(true));

  it.each(['facebook', 'instagram', 'discord', 'whatsapp', 'Telegram'])(
    '%p is not',
    (p) => expect(isThreadsOrUnknown(p)).toBe(false),
  );
});

describe('withoutThreadsAnalytics', () => {
  it('drops Threads and unknown-platform rows and counts them', () => {
    const rows = [
      { platform: 'instagram', views: 10 },
      { platform: 'threads', views: 99 },
      { platform: 'brand-new', views: 5 },
      { platform: 'facebook', views: 3 },
    ];
    const out = withoutThreadsAnalytics(rows, (r) => r.platform);
    expect(out.rows.map((r) => r.platform)).toEqual(['instagram', 'facebook']);
    expect(out.withheld).toBe(2);
  });
});

describe('inbox tools withhold Threads content', () => {
  it('list_conversations keeps the row but not the name or the words', async () => {
    const t = tools([
      row(),
      row({
        id: 'x',
        platform: 'facebook',
        title: 'Omar',
        // Omar's own words: the Threads secrets must not be reused here, or
        // the Facebook row (which keeps its text) trips the leak check.
        snippet: { authorLabel: 'Omar', text: 'see you at 5', fromMe: false },
      }),
    ]);
    const out = (await t.list_conversations.handler({}, CTX)) as {
      data: { conversations: Record<string, unknown>[] };
      refs: { label: string; details?: unknown[] }[];
    };
    expectNoThreadsContent(out);
    const [threads, fb] = out.data.conversations;
    expect(threads).toMatchObject({
      id: ID,
      platform: 'threads',
      title: THREADS_CONVERSATION_LABEL,
      contentWithheld: THREADS_WITHHELD_NOTE,
      unreadMessages: 2,
    });
    expect(threads).not.toHaveProperty('snippet');
    expect(out.refs[0].label).toBe(THREADS_CONVERSATION_LABEL);
    // Other platforms are untouched.
    expect(fb).toMatchObject({
      title: 'Omar',
      platform: 'facebook',
      snippet: 'see you at 5',
    });
  });

  it('an unknown platform is treated as Threads', async () => {
    const t = tools([row({ platform: 'nextnet' as never })]);
    const out = await t.list_conversations.handler({}, CTX);
    expectNoThreadsContent(out);
  });

  it('get_conversation returns no messages, mention or caption for Threads', async () => {
    const t = tools([row()]);
    const out = (await t.get_conversation.handler(
      { conversationId: ID },
      CTX,
    )) as { data: Record<string, unknown> };
    expectNoThreadsContent(out);
    expect(out.data.contentWithheld).toBe(THREADS_WITHHELD_NOTE);
    expect(out.data).not.toHaveProperty('messages');
    expect(out.data).not.toHaveProperty('mention');
    expect(out.data).not.toHaveProperty('post');
  });

  it('get_conversation still returns content for a non-Threads platform', async () => {
    const t = tools([row({ platform: 'instagram' })]);
    const out = (await t.get_conversation.handler(
      { conversationId: ID },
      CTX,
    )) as { data: { messages: { text: string }[] } };
    expect(out.data.messages[0].text).toBe('buy my course now');
  });
});
