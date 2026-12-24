import { z } from 'zod';
import type {
  BulkResult,
  ConversationRow,
  InboxSort,
  InboxType,
  InboxView,
} from '../../inbox/conversations/dto/contract';
import type { BulkConversationsDto } from '../../inbox/conversations/dto/bulk.dto';
import type { ListConversationsQueryDto } from '../../inbox/conversations/dto/list-conversations.query';
import type { CreateScheduledMessageDto } from '../../inbox/dto/create-scheduled-message.dto';
import {
  INBOX_DEFAULT_LATER,
  INBOX_NOTIFY,
} from '../../drizzle/schema/inbox-user-settings.schema';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { InboxActionDeps } from './inbox-actions.deps';
import {
  CARD_RAISED_AT_HINT,
  INBOX,
  UUID_RE,
  assertPlatformOpen,
  assertReplyWindowOpen,
  cardText,
  findComment,
  loadConversation,
  platformName,
  quote,
  recipientOf,
  str,
  uuidArg,
  whatsAppHealthNote,
} from './inbox-action-kit';
import { preview, referenceFor, summarizeRow } from './inbox.tools';
import { REFERENCE_USAGE_HINT, withReferences } from './references';
import {
  THREADS_CONVERSATION_LABEL,
  THREADS_WITHHELD_NOTE,
  isThreadsOrUnknown,
} from './threads-filter';
import { CARD_RAISED_AT, type ToolPolicy } from './tool-policy';

const VIEWS = ['all', 'later', 'scheduled'] as const;
const TYPES = ['all', 'message', 'comment', 'mention'] as const;
const SORTS = ['newest', 'oldest', 'window'] as const;
const LATER_PRESETS = ['later_today', 'tomorrow', 'next_week'] as const;
const TRIAGE_ACTIONS = [
  'mark_read',
  'mark_unread',
  'later',
  'reopen',
  'assign',
  'unassign',
  'remove',
  'restore',
] as const;
type TriageAction = (typeof TRIAGE_ACTIONS)[number];

/** Same cap as BulkConversationsDto. */
const MAX_BULK = 100;
const DEFAULT_LIMIT = 15;
const MAX_LIMIT = 50;
const SHORTCUT_RE = /^[a-z0-9-]{1,32}$/;

const VIEW: ToolPolicy = {
  access: 'inbox:view',
  risk: 'R0',
  features: [INBOX],
};
const VIEW_EXTERNAL: ToolPolicy = { ...VIEW, taints: true };
const WRITE: ToolPolicy = {
  access: 'inbox:reply',
  risk: 'R1',
  features: [INBOX],
};

function pick<T extends string>(
  v: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v)
    ? (v as T)
    : fallback;
}

function idsArg(v: unknown): string[] {
  const ids = Array.isArray(v) ? [...new Set(v.map(str))] : [];
  if (ids.length === 0) throw new Error('conversationIds is required.');
  if (ids.length > MAX_BULK) {
    throw new Error(`At most ${MAX_BULK} conversations at once.`);
  }
  for (const id of ids) {
    if (!UUID_RE.test(id)) {
      throw new Error('Every conversation id must be a uuid.');
    }
  }
  return ids;
}

function isoArg(v: unknown, what: string): string {
  const raw = str(v);
  const at = new Date(raw);
  if (!raw || Number.isNaN(at.getTime())) {
    throw new Error(`${what} must be an ISO date-time.`);
  }
  return at.toISOString();
}

/** A scheduled row as the model sees it. Its target label is withheld for Threads. */
function summarizeScheduled(s: {
  id: string;
  inboxConversationId: string | null;
  platform?: string;
  targetLabel: string | null;
  text: string;
  sendAt: string;
  status: string;
  error: string | null;
  type: string;
}) {
  const threads = isThreadsOrUnknown(s.platform);
  return {
    id: s.id,
    conversationId: s.inboxConversationId,
    platform: s.platform ?? null,
    kind: s.type,
    to: threads ? THREADS_CONVERSATION_LABEL : s.targetLabel,
    text: preview(s.text, 200),
    sendAt: s.sendAt,
    status: s.status,
    ...(s.error ? { error: s.error } : {}),
  };
}

/**
 * Finding, triaging and organising inbox conversations, plus the per-person
 * inbox settings, saved replies and scheduled replies.
 *
 * Every policy mirrors its REST route: reads need `inbox:view`, writes
 * `inbox:reply`, and the whole Inbox sits behind the `inbox:use` plan
 * feature. Results that carry what outsiders wrote taint the turn. Threads
 * rows go through the same filter as list_conversations.
 */
export function createInboxManageTools(
  deps: InboxActionDeps,
): AgentToolDefinition[] {
  const schedulePolicy: ToolPolicy = {
    access: 'inbox:reply',
    risk: 'R2',
    bridge: 'typed-yes',
    features: [INBOX],
    confirm: async (args, ctx) => {
      const p = await prepareSchedule(deps, args, ctx);
      return {
        summary: cardText(
          `Schedule this ${platformName(p.row.platform)} reply to ${recipientOf(p.row)} for ${p.sendAt}:\n"${quote(p.text)}"`,
          p.notes,
        ),
        yesLabel: 'Yes, schedule it',
      };
    },
  };

  return [
    {
      name: 'inbox_find',
      description:
        'Search and filter inbox conversations — the Inbox list with every filter it has. Use it for "find the chat with Sara", "what is assigned to me", "unassigned Instagram DMs", "which windows are closing soonest". Filters combine: q (name or message text), view (all / later / scheduled), type (message / comment / mention), channelIds, assigned (me / unassigned), unread, sort (newest / oldest / window = reply window closing first). Pass nextCursor back as cursor for the next page.\n\n' +
        'Count CONVERSATIONS, not people. Threads conversations never carry names or text, and are left out of a text search.' +
        REFERENCE_USAGE_HINT,
      inputSchema: {
        q: z
          .string()
          .max(200)
          .optional()
          .describe('Search text: a name or words from the messages.'),
        view: z.enum(VIEWS).optional(),
        type: z.enum(TYPES).optional(),
        channelIds: z
          .array(z.number().int().positive())
          .max(50)
          .optional()
          .describe('Channel ids from list_channels.'),
        assigned: z.enum(['me', 'unassigned']).optional(),
        unread: z.boolean().optional(),
        sort: z.enum(SORTS).optional(),
        cursor: z.string().max(500).optional(),
        limit: z
          .number()
          .int()
          .optional()
          .describe(`1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}.`),
      },
      policy: VIEW_EXTERNAL,
      handler: async (args, ctx) => {
        const q = str(args.q);
        const channelIds = Array.isArray(args.channelIds)
          ? args.channelIds.map(Number)
          : [];
        if (channelIds.some((n) => !(Number.isInteger(n) && n > 0))) {
          return {
            error:
              'channelIds must be channel ids from list_channels (numbers).',
          };
        }
        const limit = Math.min(
          Math.max(Math.trunc(Number(args.limit)) || DEFAULT_LIMIT, 1),
          MAX_LIMIT,
        );
        const query = {
          view: pick<InboxView>(args.view, VIEWS, 'all'),
          type: pick<InboxType>(args.type, TYPES, 'all'),
          sort: pick<InboxSort>(args.sort, SORTS, 'newest'),
          limit,
          ...(q ? { q } : {}),
          ...(channelIds.length ? { channelIds } : {}),
          ...(args.assigned === 'me' || args.assigned === 'unassigned'
            ? { assigned: args.assigned }
            : {}),
          ...(args.unread === true ? { unread: true } : {}),
          ...(str(args.cursor) ? { cursor: str(args.cursor) } : {}),
        } as ListConversationsQueryDto;
        const res = await deps.list.list(ctx.workspaceId, ctx.userId, query);
        let rows = res.rows.slice(0, limit);
        // A text match on a Threads row would tell the model what a Threads
        // user wrote, so a search drops those rows altogether.
        let threadsLeftOut = 0;
        if (q) {
          const kept = rows.filter((r) => !isThreadsOrUnknown(r.platform));
          threadsLeftOut = rows.length - kept.length;
          rows = kept;
        }
        return withReferences(
          {
            totalConversations: res.total,
            showing: rows.length,
            conversations: rows.map(summarizeRow),
            nextCursor: res.nextCursor,
            ...(threadsLeftOut
              ? {
                  threadsLeftOut,
                  note: 'Threads conversations are not searched by text.',
                }
              : {}),
          },
          rows.map(referenceFor),
        );
      },
    },

    {
      name: 'inbox_contact_profile',
      description:
        'Who the person in a conversation is: their name, handle and profile link, when they first wrote, how many conversations they have had with the workspace, how many times they commented on its posts, and their recent activity.',
      inputSchema: {
        conversationId: z.string().describe('The conversation id (a uuid).'),
      },
      policy: VIEW_EXTERNAL,
      handler: async (args, ctx) => {
        const detail = await loadConversation(deps, ctx, args.conversationId);
        if (isThreadsOrUnknown(detail.row.platform)) {
          return {
            conversation: summarizeRow(detail.row),
            contentWithheld: THREADS_WITHHELD_NOTE,
          };
        }
        const stats = await deps.detail.getProfile(
          ctx.workspaceId,
          detail.row.id,
        );
        return withReferences(
          {
            platform: detail.row.platform,
            person: detail.participant
              ? {
                  name: detail.participant.displayName,
                  handle: detail.participant.handle,
                  profileUrl: detail.participant.profileUrl,
                }
              : { name: detail.row.title },
            firstMessageAt: stats.firstMessageAt,
            conversations: stats.conversations,
            commentsOnYourPosts: stats.commentsOnOurPosts,
            recent: stats.recent.slice(0, 10).map((r) => ({
              what: preview(r.label, 140),
              at: r.at,
              conversationId: r.conversationId,
            })),
          },
          [referenceFor(detail.row)],
        );
      },
    },

    {
      name: 'list_team_members',
      description:
        'The people in this workspace with their role (OWNER, ADMIN, MEMBER, GUEST) and user id. Use it to assign a conversation ("give this to Sara") or to @mention someone in an internal note.',
      inputSchema: {},
      policy: { access: 'team:view', risk: 'R0' },
      handler: async (_args, ctx) => {
        const res = (await deps.members.getMembers(
          ctx.workspaceId,
          ctx.userId,
        )) as {
          owner: { id: string; name: string | null } | null | undefined;
          members: {
            role?: string | null;
            user?: { id: string; name: string | null } | null;
          }[];
        };
        const people = [
          ...(res.owner
            ? [
                {
                  userId: res.owner.id,
                  name: res.owner.name ?? '',
                  role: 'OWNER',
                },
              ]
            : []),
          ...res.members.flatMap((m) =>
            m.user
              ? [
                  {
                    userId: m.user.id,
                    name: m.user.name ?? '',
                    role: m.role ?? 'MEMBER',
                  },
                ]
              : [],
          ),
        ];
        return {
          members: people.map((p) => ({
            ...p,
            isYou: p.userId === ctx.userId,
          })),
        };
      },
    },

    {
      name: 'inbox_triage',
      description:
        'Organise conversations, one or many at once (up to 100 ids): mark_read, mark_unread, later (snooze — give laterPreset, or laterUntil, and/or laterUntilReply to wake when they write), reopen (back to All), assign (assigneeUserId from list_team_members), unassign, remove (out of the inbox; restore brings it back), restore. Nothing is sent to anyone.',
      inputSchema: {
        action: z.enum(TRIAGE_ACTIONS),
        conversationIds: z.array(z.string()).min(1).max(MAX_BULK),
        laterPreset: z.enum(LATER_PRESETS).optional(),
        laterUntil: z.string().optional().describe('ISO date-time to wake it.'),
        laterUntilReply: z.boolean().optional(),
        assigneeUserId: z.string().optional(),
      },
      policy: WRITE,
      handler: async (args, ctx) => {
        const action = args.action as TriageAction;
        if (!(TRIAGE_ACTIONS as readonly string[]).includes(action)) {
          return {
            error: `action must be one of: ${TRIAGE_ACTIONS.join(', ')}.`,
          };
        }
        const ids = idsArg(args.conversationIds);
        const ws = ctx.workspaceId;

        if (
          action === 'mark_read' ||
          action === 'remove' ||
          action === 'restore'
        ) {
          const done: string[] = [];
          const failed: { id: string; error: string }[] = [];
          for (const id of ids) {
            try {
              if (action === 'mark_read') await deps.mutations.markRead(ws, id);
              else if (action === 'remove') await deps.mutations.remove(ws, id);
              else await deps.mutations.restore(ws, id);
              done.push(id);
            } catch (err) {
              failed.push({
                id,
                error: err instanceof Error ? err.message : 'failed',
              });
            }
          }
          return {
            ok: failed.length === 0,
            action,
            updated: done.length,
            ...(failed.length ? { failed } : {}),
          };
        }

        const body: BulkConversationsDto = { ids, action: 'open' };
        if (action === 'mark_unread') body.action = 'unread';
        else if (action === 'reopen') body.action = 'open';
        else if (action === 'assign' || action === 'unassign') {
          body.action = 'assign';
          body.assigneeUserId =
            action === 'unassign'
              ? null
              : uuidArg(args.assigneeUserId, 'assigneeUserId');
        } else {
          body.action = 'later';
          const preset = str(args.laterPreset);
          if (preset)
            body.laterPreset = pick(preset, LATER_PRESETS, 'tomorrow');
          if (str(args.laterUntil))
            body.laterUntil = isoArg(args.laterUntil, 'laterUntil');
          if (args.laterUntilReply === true) body.laterUntilReply = true;
          if (!body.laterPreset && !body.laterUntil && !body.laterUntilReply) {
            return {
              error: 'later needs laterPreset, laterUntil or laterUntilReply.',
            };
          }
        }
        const res: BulkResult = await deps.mutations.bulk(ws, ctx.userId, body);
        return withReferences(
          {
            ok: true,
            action,
            updated: res.rows.length,
            conversations: res.rows.map(summarizeRow),
          },
          res.rows.map(referenceFor),
        );
      },
    },

    {
      name: 'inbox_note',
      description:
        'Add an internal note to a conversation (only the team sees it — it is never sent to the customer), optionally @mentioning teammates by user id (list_team_members), or delete a note by its id.',
      inputSchema: {
        action: z.enum(['add', 'delete']),
        conversationId: z.string().describe('The conversation id (a uuid).'),
        body: z.string().max(5000).optional(),
        mentionUserIds: z.array(z.string()).max(20).optional(),
        noteId: z.string().optional().describe('delete: the note id.'),
      },
      policy: WRITE,
      handler: async (args, ctx) => {
        const conversationId = uuidArg(args.conversationId, 'conversationId');
        if (args.action === 'delete') {
          await deps.notes.remove(
            ctx.workspaceId,
            conversationId,
            uuidArg(args.noteId, 'noteId'),
            ctx.userId,
          );
          return { ok: true, deleted: true };
        }
        const body = str(args.body);
        if (!body) return { error: 'A note needs a body.' };
        const mentionUserIds = Array.isArray(args.mentionUserIds)
          ? args.mentionUserIds.map((m) => uuidArg(m, 'mentionUserIds'))
          : [];
        const note = await deps.notes.create(
          ctx.workspaceId,
          conversationId,
          ctx.userId,
          {
            body,
            mentionUserIds,
          },
        );
        return { ok: true, noteId: note.id };
      },
    },

    {
      name: 'inbox_scheduled',
      description:
        'Replies queued to send later: list them (optionally by status or date range), schedule a new reply in a conversation (sendAt, ISO; for a comment thread give commentId; the app shows the user a card first), or cancel one by id.',
      inputSchema: {
        action: z.enum(['list', 'schedule', 'cancel']),
        status: z
          .enum(['pending', 'sending', 'sent', 'failed', 'cancelled'])
          .optional(),
        from: z.string().optional().describe('list: YYYY-MM-DD lower bound.'),
        to: z.string().optional().describe('list: YYYY-MM-DD upper bound.'),
        conversationId: z.string().optional(),
        text: z.string().max(10_000).optional(),
        sendAt: z.string().optional().describe('schedule: ISO date-time.'),
        commentId: z
          .string()
          .optional()
          .describe('schedule, comment threads: the comment to answer.'),
        replyToMessageId: z
          .string()
          .optional()
          .describe('schedule, direct messages: the message to answer.'),
        scheduledId: z
          .string()
          .optional()
          .describe('cancel: the scheduled reply id.'),
        [CARD_RAISED_AT]: z.string().optional().describe(CARD_RAISED_AT_HINT),
      },
      policy: (args) =>
        args.action === 'list'
          ? VIEW
          : args.action === 'cancel'
            ? WRITE
            : schedulePolicy,
      handler: async (args, ctx) => {
        if (args.action === 'list') {
          const day = /^\d{4}-\d{2}-\d{2}/;
          const rows = await deps.scheduled.list(ctx.workspaceId, ctx.userId, {
            ...(args.status ? { status: args.status as never } : {}),
            ...(day.test(str(args.from)) ? { from: str(args.from) } : {}),
            ...(day.test(str(args.to)) ? { to: str(args.to) } : {}),
          });
          return {
            total: rows.length,
            scheduled: rows.slice(0, 50).map(summarizeScheduled),
          };
        }
        if (args.action === 'cancel') {
          await deps.scheduled.cancel(
            ctx.workspaceId,
            ctx.userId,
            uuidArg(args.scheduledId, 'scheduledId'),
          );
          return { ok: true, cancelled: true };
        }
        const p = await prepareSchedule(deps, args, ctx);
        const dto: CreateScheduledMessageDto = {
          inboxConversationId: p.row.id,
          text: p.text,
          sendAt: p.sendAt,
          ...(p.parentItemId ? { parentItemId: p.parentItemId } : {}),
          ...(p.replyToItemId ? { replyToItemId: p.replyToItemId } : {}),
        };
        const created = await deps.scheduled.create(
          ctx.workspaceId,
          ctx.userId,
          dto,
        );
        return { ok: true, scheduledId: created.id, sendAt: created.sendAt };
      },
    },

    {
      name: 'saved_replies',
      description:
        "The workspace's saved replies (canned answers typed with /shortcut): list (optionally search q), create (name, shortcut of a-z 0-9 -, body), update, delete. Use list before drafting a common answer.",
      inputSchema: {
        action: z.enum(['list', 'create', 'update', 'delete']),
        q: z.string().max(60).optional(),
        id: z
          .string()
          .optional()
          .describe('update / delete: the saved reply id.'),
        name: z.string().max(60).optional(),
        shortcut: z.string().max(32).optional(),
        body: z.string().max(5000).optional(),
      },
      policy: (args) => (args.action === 'list' ? VIEW : WRITE),
      handler: async (args, ctx) => {
        const ws = ctx.workspaceId;
        if (args.action === 'list') {
          const items = await deps.savedReplies.list(
            ws,
            str(args.q) || undefined,
          );
          return {
            savedReplies: items.slice(0, 50).map((r) => ({
              id: r.id,
              name: r.name,
              shortcut: r.shortcut,
              body: preview(r.body, 400),
              usageCount: r.usageCount,
            })),
          };
        }
        if (args.action === 'delete') {
          await deps.savedReplies.remove(ws, uuidArg(args.id, 'id'));
          return { ok: true, deleted: true };
        }
        const shortcut = str(args.shortcut);
        if (shortcut && !SHORTCUT_RE.test(shortcut)) {
          return {
            error: 'shortcut must be 1-32 characters of a-z, 0-9 and -.',
          };
        }
        const fields = {
          ...(str(args.name) ? { name: str(args.name) } : {}),
          ...(shortcut ? { shortcut } : {}),
          ...(str(args.body) ? { body: str(args.body) } : {}),
        };
        if (args.action === 'create') {
          if (!fields.name || !fields.shortcut || !fields.body) {
            return { error: 'create needs a name, a shortcut and a body.' };
          }
          const r = await deps.savedReplies.create(ws, ctx.userId, {
            name: fields.name,
            shortcut: fields.shortcut,
            body: fields.body,
          });
          return { ok: true, id: r.id, shortcut: r.shortcut };
        }
        const r = await deps.savedReplies.update(
          ws,
          uuidArg(args.id, 'id'),
          fields,
        );
        return { ok: true, id: r.id, shortcut: r.shortcut };
      },
    },

    {
      name: 'inbox_settings',
      description:
        "The user's OWN inbox preferences in this workspace (they affect no one else): defaultLater (later_today / tomorrow / next_week), notify (assigned_and_mentions / everything / nothing), replyWindowWarnings, aiQuickReplies. get, or update the fields given.",
      inputSchema: {
        action: z.enum(['get', 'update']),
        defaultLater: z.enum(INBOX_DEFAULT_LATER).optional(),
        notify: z.enum(INBOX_NOTIFY).optional(),
        replyWindowWarnings: z.boolean().optional(),
        aiQuickReplies: z.boolean().optional(),
      },
      // The REST route lets any member (GUEST included) read and write their
      // own settings: `inbox:view` both ways.
      policy: (args) =>
        args.action === 'update' ? { ...VIEW, risk: 'R1' } : VIEW,
      handler: async (args, ctx) => {
        if (args.action !== 'update') {
          return {
            settings: await deps.settings.get(ctx.userId, ctx.workspaceId),
          };
        }
        const dto = {
          ...((INBOX_DEFAULT_LATER as readonly unknown[]).includes(
            args.defaultLater,
          )
            ? {
                defaultLater:
                  args.defaultLater as (typeof INBOX_DEFAULT_LATER)[number],
              }
            : {}),
          ...((INBOX_NOTIFY as readonly unknown[]).includes(args.notify)
            ? { notify: args.notify as (typeof INBOX_NOTIFY)[number] }
            : {}),
          ...(typeof args.replyWindowWarnings === 'boolean'
            ? { replyWindowWarnings: args.replyWindowWarnings }
            : {}),
          ...(typeof args.aiQuickReplies === 'boolean'
            ? { aiQuickReplies: args.aiQuickReplies }
            : {}),
        };
        if (Object.keys(dto).length === 0) {
          return { error: 'Give at least one setting to change.' };
        }
        return {
          ok: true,
          settings: await deps.settings.update(
            ctx.userId,
            ctx.workspaceId,
            dto,
          ),
        };
      },
    },
  ];
}

interface PreparedSchedule {
  row: ConversationRow;
  text: string;
  sendAt: string;
  parentItemId: string | null;
  replyToItemId: string | null;
  notes: string[];
}

/**
 * Checks for a scheduled reply, before the card and again when it is
 * created: the conversation is this workspace's, its platform is open, the
 * window has not closed, and the send time is inside it (the composer's
 * "latest send later" cap).
 */
async function prepareSchedule(
  deps: InboxActionDeps,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<PreparedSchedule> {
  const detail = await loadConversation(deps, ctx, args.conversationId);
  const row = detail.row;
  await assertPlatformOpen(deps, ctx, row.platform);
  assertReplyWindowOpen(row);
  const text = str(args.text);
  if (!text) throw new Error('A scheduled reply needs a text.');
  const sendAt = isoArg(args.sendAt, 'sendAt');
  if (new Date(sendAt).getTime() <= Date.now()) {
    throw new Error('sendAt must be in the future.');
  }
  if (!detail.canSendLater) {
    throw new Error(
      'The reply window closes too soon to schedule a reply here.',
    );
  }
  if (
    detail.latestSendLaterAt &&
    new Date(sendAt).getTime() > new Date(detail.latestSendLaterAt).getTime()
  ) {
    throw new Error(
      `The reply window closes before then: the latest time a reply can be scheduled is ${detail.latestSendLaterAt}.`,
    );
  }

  let parentItemId: string | null = null;
  let replyToItemId: string | null = null;
  if (row.kind === 'comment_thread') {
    const id = uuidArg(args.commentId, 'commentId');
    if (!findComment(detail.comments, id)) {
      throw new Error('No comment with that id in this conversation.');
    }
    parentItemId = id;
  } else if (row.kind === 'mention') {
    const head = (detail.comments ?? []).find((c) => !c.fromMe);
    if (!head) throw new Error('This mention has nothing to reply to.');
    parentItemId = head.id;
  } else if (str(args.replyToMessageId)) {
    const id = uuidArg(args.replyToMessageId, 'replyToMessageId');
    if (!detail.timeline.some((e) => e.kind === 'message' && e.id === id)) {
      throw new Error('No message with that id in this conversation.');
    }
    replyToItemId = id;
  }

  const health = await whatsAppHealthNote(
    deps,
    ctx,
    row.platform,
    row.channelId,
  );
  return {
    row,
    text,
    sendAt,
    parentItemId,
    replyToItemId,
    notes: health ? [health] : [],
  };
}
