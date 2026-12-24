import { NotFoundException } from '@nestjs/common';
import type {
  CommentNode,
  ConversationDetail,
  ConversationRow,
} from '../../../inbox/conversations/dto/contract';
import type { ToolContext } from '../../maestro.types';
import type { InboxActionDeps } from '../inbox-actions.deps';
import type { ToolFeature } from '../tool-policy';

/**
 * Hand-rolled fakes for the inbox action tool specs (no jest globals, so the
 * file also type-checks in the build). Every service records its calls and,
 * like the real ones, refuses another workspace's data.
 */

export const WS = 'ws-1';
export const FOREIGN_WS = 'ws-2';
export const CONV = '11111111-1111-4111-8111-111111111111';
export const MSG = '22222222-2222-4222-8222-222222222222';
export const COMMENT = '33333333-3333-4333-8333-333333333333';
export const LIB = '44444444-4444-4444-8444-444444444444';
export const TEMPLATE = '55555555-5555-4555-8555-555555555555';
export const USER_B = '66666666-6666-4666-8666-666666666666';

export function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    userId: 'u1',
    workspaceId: WS,
    turn: { tainted: false, startedAt: '2026-12-24T10:00:00.000Z' },
    ...over,
  };
}

export function row(over: Partial<ConversationRow> = {}): ConversationRow {
  return {
    id: CONV,
    kind: 'dm',
    threadKey: '7:pnid:15551234567',
    channelId: 7,
    channelLabel: 'Shop WA',
    platform: 'whatsapp',
    status: 'open',
    title: 'Omar Hassan',
    avatarUrl: null,
    thumbnailUrl: null,
    snippet: {
      authorLabel: 'Omar Hassan',
      text: 'Is it in stock?',
      fromMe: false,
      attachment: null,
    },
    isGroup: false,
    unreadCount: 1,
    lastMessageAt: '2026-12-24T09:00:00.000Z',
    assignee: null,
    assignedBy: null,
    assignedAt: null,
    laterUntil: null,
    laterUntilReply: false,
    doneBy: null,
    doneAt: null,
    doneVia: null,
    replyWindow: {
      closesAt: new Date(Date.now() + 10 * 3600_000).toISOString(),
      state: 'open',
    },
    scheduled: null,
    campaign: null,
    contentRedacted: false,
    ...over,
  };
}

const ALLOW = { allowed: true };

export function comment(over: Partial<CommentNode> = {}): CommentNode {
  return {
    id: COMMENT,
    parentId: null,
    author: { handle: 'omar.h', displayName: 'Omar Hassan', avatarUrl: null },
    text: 'Love this! What size is it?',
    at: '2026-12-24T09:00:00.000Z',
    fromMe: false,
    sentBy: null,
    unread: true,
    answered: false,
    isHidden: false,
    likeCount: 0,
    likedByUs: false,
    contentRedacted: false,
    permalink: null,
    actions: {
      reply: ALLOW,
      like: ALLOW,
      hide: ALLOW,
      delete: ALLOW,
      privateReply: ALLOW,
    },
    replies: [],
    ...over,
  };
}

export function detail(
  over: Partial<ConversationDetail> = {},
): ConversationDetail {
  return {
    row: row(),
    participant: null,
    post: null,
    mention: null,
    channelChat: null,
    comments: null,
    timeline: [
      {
        kind: 'message',
        id: MSG,
        from: 'them',
        author: {
          handle: '+15551234567',
          displayName: 'Omar Hassan',
          avatarUrl: null,
        },
        text: 'Is it in stock?',
        at: '2026-12-24T09:00:00.000Z',
        attachments: [],
        sentBy: null,
        canDelete: false,
      },
    ],
    latestSendLaterAt: null,
    canSendLater: true,
    ...over,
  };
}

export interface Call {
  method: string;
  args: unknown[];
}

export interface Fakes {
  deps: InboxActionDeps;
  calls: Call[];
  called(method: string): Call[];
  /** What features.check refuses: a launch name → refusal sentence. */
  refuseLaunch: Record<string, string>;
  /** WhatsApp quality the health read reports. */
  quality: 'high' | 'medium' | 'low' | 'unknown';
  /** Make the next sendDm / reply throw this. */
  sendError?: Error;
}

/** Fakes over one conversation, owned by WS. */
export function fakes(d: ConversationDetail = detail()): Fakes {
  const calls: Call[] = [];
  const rec =
    (method: string, result: (...a: unknown[]) => unknown = () => ({})) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
      return Promise.resolve(result(...args) as never);
    };
  const f: Fakes = {
    calls,
    called: (m) => calls.filter((c) => c.method === m),
    refuseLaunch: {},
    quality: 'high',
    deps: undefined as unknown as InboxActionDeps,
  };
  const send =
    (method: string) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
      if (f.sendError) return Promise.reject(f.sendError);
      return Promise.resolve({} as never);
    };
  f.deps = {
    inbox: {
      sendDm: send('sendDm'),
      reply: send('reply'),
      commentOnPost: rec('commentOnPost'),
      reactToDm: rec('reactToDm'),
      editDm: rec('editDm'),
      deleteDm: rec('deleteDm'),
      sendDmTemplate: rec('sendDmTemplate'),
    },
    detail: {
      getDetail: (ws: string, id: string) => {
        calls.push({ method: 'getDetail', args: [ws, id] });
        if (ws !== WS || id !== d.row.id)
          return Promise.reject(new NotFoundException());
        return Promise.resolve(d);
      },
      getProfile: rec('getProfile', () => ({
        firstMessageAt: '2026-01-01T00:00:00.000Z',
        conversations: 2,
        commentsOnOurPosts: 5,
        recent: [],
      })),
    },
    list: {
      list: rec('list', () => ({ rows: [d.row], nextCursor: null, total: 1 })),
    },
    mutations: {
      bulk: rec('bulk', () => ({
        rows: [d.row],
        undo: { ids: [], previous: {} },
      })),
      markRead: rec('markRead', () => ({ row: d.row })),
      remove: rec('remove', () => ({ ok: true })),
      restore: rec('restore', () => ({ row: d.row })),
    },
    notes: {
      create: rec('notesCreate', () => ({ id: 'note-1' })),
      remove: rec('notesRemove', () => ({ ok: true })),
    },
    comments: {
      like: rec('like'),
      hide: rec('hide'),
      delete: rec('commentDelete'),
      privateReply: rec('privateReply'),
    },
    scheduled: {
      list: rec('scheduledList', () => []),
      create: rec('scheduledCreate', () => ({
        id: 'sch-1',
        sendAt: '2026-12-24T12:00:00.000Z',
      })),
      cancel: rec('scheduledCancel', () => ({ ok: true, success: true })),
    },
    savedReplies: {
      list: rec('savedList', () => []),
      create: rec('savedCreate', () => ({ id: 'sr-1', shortcut: 'hi' })),
      update: rec('savedUpdate', () => ({ id: 'sr-1', shortcut: 'hi' })),
      remove: rec('savedRemove'),
    },
    settings: {
      get: rec('settingsGet', () => ({})),
      update: rec('settingsUpdate', () => ({})),
    },
    contacts: {
      create: rec('contactCreate', () => ({
        id: 'c1',
        name: 'A',
        phone: null,
        email: null,
        tags: [],
        source: 'manual',
      })),
      update: rec('contactUpdate', () => ({
        id: 'c1',
        name: 'A',
        phone: null,
        email: null,
        tags: [],
        source: 'manual',
      })),
      remove: rec('contactRemove'),
      bulkTags: rec('contactBulkTags', () => ({ updated: 1 })),
    },
    contactsRead: {
      list: rec('contactList', () => ({
        items: [],
        nextCursor: null,
        total: 0,
        defaultCountry: null,
      })),
      get: rec('contactGet', () => ({
        id: 'c1',
        name: 'Ali Raza',
        phone: '+923001234567',
        email: null,
        tags: [],
        source: 'manual',
        optIn: [],
        chat: null,
      })),
      tags: rec('contactTags', () => ({ items: [] })),
    },
    waNewMessage: {
      resolve: rec('resolve', () => ({
        phone: '+15551234567',
        threadKey: '7:pnid:15551234567',
        conversationId: null,
        name: null,
        consent: null,
        needsConsent: true,
      })),
      recordConsent: rec('recordConsent', () => ({
        at: 'now',
        byUserId: 'u1',
      })),
      health: () =>
        Promise.resolve({
          quality: { rating: null, level: f.quality },
          limit: null,
          limitAvailable: false,
          fetchedAt: 'now',
        }),
    },
    templatePicker: {
      forThread: rec('forThread', () => ({
        contact: {
          firstName: 'Omar',
          phone: '+15551234567',
          lastTemplateLanguage: null,
        },
        groups: {
          usedWithContact: [],
          ready: [
            {
              id: TEMPLATE,
              name: 'order_update',
              language: 'en_US',
              category: 'UTILITY',
              needsInput: 1,
              preview: { body: 'Hi {{1}}, your order shipped.', header: null },
              spec: {
                variables: [{ component: 'BODY', key: '1', sample: 'Omar' }],
              },
              lastSentToContactAt: null,
              line: '',
            },
          ],
          waiting: [],
          cantSend: [],
        },
        libraryCounts: { drafts: 0, rejected: 0 },
      })),
    },
    members: {
      getMembers: rec('getMembers', () => ({
        owner: { id: 'u1', name: 'Owner One', email: 'owner@example.com' },
        members: [
          {
            role: 'MEMBER',
            user: { id: USER_B, name: 'Sara', email: 'sara@example.com' },
          },
        ],
        totalMembers: 2,
      })),
    },
    libraryItems: {
      findOne: (ws: string, id: string) => {
        calls.push({ method: 'libraryFindOne', args: [ws, id] });
        if (ws !== WS || id !== LIB)
          return Promise.reject(new NotFoundException());
        return Promise.resolve({
          id: LIB,
          name: 'shirt.jpg',
          fileUrl: 'https://cdn.example.com/shirt.jpg',
          mimeType: 'image/jpeg',
          fileSize: 1000,
        });
      },
    },
    features: {
      check: (features: ToolFeature[]): Promise<string | null> => {
        for (const ft of features) {
          if ('launch' in ft && f.refuseLaunch[ft.launch])
            return Promise.resolve(f.refuseLaunch[ft.launch]);
        }
        return Promise.resolve(null);
      },
    },
  } as unknown as InboxActionDeps;
  return f;
}
