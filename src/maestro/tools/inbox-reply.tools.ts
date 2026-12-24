import { z } from 'zod';
import type {
  CommentActions,
  ConversationDetail,
  TimelineEntry,
} from '../../inbox/conversations/dto/contract';
import type { DmAttachmentInput } from '../../inbox/adapters/inbox-adapter.interface';
import type { ContactCard, SharedLocation } from '../../inbox/lib/dm-card';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { InboxActionDeps } from './inbox-actions.deps';
import {
  CARD_RAISED_AT_HINT,
  INBOX,
  assertPlatformOpen,
  assertReplyWindowOpen,
  cardText,
  findComment,
  loadConversation,
  platformName,
  quote,
  recipientOf,
  str,
  typingStartedAtOf,
  uuidArg,
  whatsAppHealthNote,
  windowClosingNote,
  withCollisionGuard,
} from './inbox-action-kit';
import { CARD_RAISED_AT, type ToolPolicy } from './tool-policy';
import { isThreadsOrUnknown } from './threads-filter';

/** Same cap as the send routes (SendDmDto / ReplyDto). */
const TEXT_MAX = 10_000;
/** Same cap as PrivateReplyDto. */
const PRIVATE_REPLY_MAX = 1000;
const MAX_MEDIA = 10;

/** Card platforms: contact cards and locations go out on these only. */
const CARD_PLATFORMS = new Set(['whatsapp', 'telegram']);

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  pdf: 'application/pdf',
};

function kindOfMime(mime: string): DmAttachmentInput['kind'] {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'file';
}

function mimeOfUrl(url: string): string | null {
  const path = url.split(/[?#]/)[0];
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return MIME_BY_EXT[ext] ?? null;
}

/**
 * Attachments from the workspace's library (by id) or a public https URL.
 * The library read is scoped to ctx.workspaceId, so another workspace's item
 * is "not found".
 */
async function resolveMedia(
  deps: Pick<InboxActionDeps, 'libraryItems'>,
  ctx: ToolContext,
  raw: unknown,
): Promise<DmAttachmentInput[]> {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  if (raw.length > MAX_MEDIA) {
    throw new Error(`At most ${MAX_MEDIA} attachments can go in one message.`);
  }
  const out: DmAttachmentInput[] = [];
  for (const m of raw as Record<string, unknown>[]) {
    const libraryId = str(m?.libraryItemId);
    if (libraryId) {
      let item: Record<string, unknown> | null = null;
      try {
        item = (await deps.libraryItems.findOne(
          ctx.workspaceId,
          uuidArg(libraryId, 'libraryItemId'),
        )) as Record<string, unknown> | null;
      } catch {
        item = null;
      }
      const url = str(item?.fileUrl) || str(item?.url);
      if (!item || !url) {
        throw new Error('No library file with that id in this workspace.');
      }
      const mime =
        str(item.mimeType) || mimeOfUrl(url) || 'application/octet-stream';
      out.push({
        kind: kindOfMime(mime),
        url,
        contentType: mime,
        name: str(item.name) || null,
        size: typeof item.fileSize === 'number' ? item.fileSize : null,
      });
      continue;
    }
    const url = str(m?.url);
    if (!/^https:\/\/\S+$/i.test(url) || url.length > 2000) {
      throw new Error('A media URL must be a public https:// link.');
    }
    const mime = mimeOfUrl(url);
    if (!mime) {
      throw new Error(
        'That link is not a recognised image, video, audio or PDF file. Use a file from the library instead.',
      );
    }
    out.push({ kind: kindOfMime(mime), url, contentType: mime });
  }
  return out;
}

function contactOf(raw: unknown): ContactCard | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const c = raw as Record<string, unknown>;
  const name = str(c.name);
  const phones = Array.isArray(c.phones)
    ? c.phones.map(str).filter(Boolean)
    : [];
  if (!name || phones.length === 0) {
    throw new Error('A contact card needs a name and at least one phone.');
  }
  const emails = Array.isArray(c.emails)
    ? c.emails.map(str).filter(Boolean)
    : [];
  return { name, phones, emails };
}

function locationOf(raw: unknown): SharedLocation | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const l = raw as Record<string, unknown>;
  const latitude = Number(l.latitude);
  const longitude = Number(l.longitude);
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    Math.abs(latitude) > 90 ||
    Math.abs(longitude) > 180
  ) {
    throw new Error('A location needs a valid latitude and longitude.');
  }
  return {
    latitude,
    longitude,
    name: str(l.name) || null,
    address: str(l.address) || null,
  };
}

type MessageEntry = Extract<TimelineEntry, { kind: 'message' }>;

function messageIn(d: ConversationDetail, id: string): MessageEntry | null {
  for (const e of d.timeline) {
    if (e.kind === 'message' && e.id === id) return e;
  }
  return null;
}

interface PreparedReply {
  detail: ConversationDetail;
  recipient: string;
  text: string;
  attachments: DmAttachmentInput[];
  contact?: ContactCard;
  location?: SharedLocation;
  replyTo: MessageEntry | null;
  /** A mention is answered as a reply to its first (their) node. */
  mentionItemId: string | null;
  notes: string[];
}

/**
 * Everything that must hold before a reply may be offered AND before it is
 * sent: the conversation is this workspace's, its platform is open, the
 * reply window has not closed, and the content is sendable there. Run for
 * the card and again on the approved run.
 */
async function prepareReply(
  deps: InboxActionDeps,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<PreparedReply> {
  const detail = await loadConversation(deps, ctx, args.conversationId);
  const row = detail.row;
  if (row.kind === 'comment_thread') {
    throw new Error(
      'This conversation is a comment thread on a post. Reply to one comment with inbox_comment (action "reply"), or comment on the post with inbox_comment (action "comment_on_post").',
    );
  }
  await assertPlatformOpen(deps, ctx, row.platform);
  assertReplyWindowOpen(row);

  const text = typeof args.text === 'string' ? args.text.trim() : '';
  if (text.length > TEXT_MAX) {
    throw new Error(`A message can be at most ${TEXT_MAX} characters.`);
  }
  const contact = contactOf(args.contact);
  const location = locationOf(args.location);
  const attachments = await resolveMedia(deps, ctx, args.media);
  if (contact && location) {
    throw new Error('Send a contact card or a location, not both at once.');
  }
  if ((contact || location) && attachments.length) {
    throw new Error(
      'A contact card or a location goes on its own, without files.',
    );
  }
  if ((contact || location) && !CARD_PLATFORMS.has(row.platform)) {
    throw new Error(
      `${platformName(row.platform)} cannot receive contact cards or locations. Only WhatsApp and Telegram can.`,
    );
  }
  if (!text && !attachments.length && !contact && !location) {
    throw new Error(
      'There is nothing to send: give a text, a file, a contact card or a location.',
    );
  }

  let mentionItemId: string | null = null;
  if (row.kind === 'mention') {
    if (attachments.length || contact || location) {
      throw new Error('A mention is answered with text only.');
    }
    const head = (detail.comments ?? []).find((c) => !c.fromMe);
    if (!head) throw new Error('This mention has nothing to reply to.');
    mentionItemId = head.id;
  }

  let replyTo: MessageEntry | null = null;
  const replyToId = str(args.replyToMessageId);
  if (replyToId) {
    if (row.kind !== 'dm') {
      throw new Error('replyToMessageId only applies to direct messages.');
    }
    replyTo = messageIn(detail, uuidArg(replyToId, 'replyToMessageId'));
    if (!replyTo) {
      throw new Error('No message with that id in this conversation.');
    }
  }

  const notes = [
    windowClosingNote(row),
    await whatsAppHealthNote(deps, ctx, row.platform, row.channelId),
  ].filter((n): n is string => !!n);

  return {
    detail,
    recipient: recipientOf(row),
    text,
    attachments,
    contact,
    location,
    replyTo,
    mentionItemId,
    notes,
  };
}

/** The card for a reply, built from what will actually be sent. */
function replySummary(p: PreparedReply): string {
  const where = platformName(p.detail.row.platform);
  let summary: string;
  if (p.contact) {
    summary = `Send ${p.recipient} the contact card "${p.contact.name}" (${p.contact.phones.join(', ')}) on ${where}.`;
  } else if (p.location) {
    const place =
      p.location.name ||
      p.location.address ||
      `${p.location.latitude}, ${p.location.longitude}`;
    summary = `Send ${p.recipient} a location on ${where}: ${place}.`;
  } else {
    summary = `Send this ${where} message to ${p.recipient}:\n"${quote(p.text)}"`;
    if (p.attachments.length) {
      summary += `\nWith ${p.attachments.length} attachment${p.attachments.length === 1 ? '' : 's'}.`;
    }
  }
  if (p.replyTo) {
    const theirs = p.replyTo.text
      ? `"${quote(p.replyTo.text, 80)}"`
      : 'a message';
    summary += `\nAs a reply to ${p.replyTo.from === 'me' ? 'your' : 'their'} message ${theirs}.`;
  }
  return cardText(summary, p.notes);
}

const MEDIA_SCHEMA = z
  .array(
    z.object({
      libraryItemId: z
        .string()
        .optional()
        .describe('A file from the workspace library (search_library).'),
      url: z
        .string()
        .optional()
        .describe(
          'Or a public https:// link to an image, video, audio or PDF.',
        ),
    }),
  )
  .max(MAX_MEDIA)
  .optional();

function commentFlag(
  node: { actions: CommentActions },
  flag: keyof CommentActions,
): void {
  const f = node.actions[flag];
  if (!f.allowed) {
    throw new Error(f.reason || 'That cannot be done to this comment.');
  }
}

/** A comment's author as a card names them; Threads people are withheld. */
function authorOf(
  platform: string,
  node: {
    fromMe: boolean;
    author: { displayName: string | null; handle: string };
  },
): string {
  if (node.fromMe) return 'your';
  if (isThreadsOrUnknown(platform)) return "a Threads user's";
  return `${node.author.displayName?.trim() || node.author.handle || 'their'}'s`;
}

const COMMENT_ACTIONS = [
  'reply',
  'comment_on_post',
  'like',
  'unlike',
  'hide',
  'unhide',
  'delete',
  'private_reply',
] as const;
type CommentAction = (typeof COMMENT_ACTIONS)[number];

interface PreparedComment {
  detail: ConversationDetail;
  action: CommentAction;
  node: ReturnType<typeof findComment>;
  text: string;
}

async function prepareComment(
  deps: InboxActionDeps,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<PreparedComment> {
  const action = args.action as CommentAction;
  if (!(COMMENT_ACTIONS as readonly string[]).includes(action)) {
    throw new Error(`action must be one of: ${COMMENT_ACTIONS.join(', ')}.`);
  }
  const detail = await loadConversation(deps, ctx, args.conversationId);
  const row = detail.row;
  if (row.kind === 'dm') {
    throw new Error('This is a direct message conversation: use inbox_reply.');
  }
  await assertPlatformOpen(deps, ctx, row.platform);

  const text = typeof args.text === 'string' ? args.text.trim() : '';
  const needsText =
    action === 'reply' ||
    action === 'comment_on_post' ||
    action === 'private_reply';
  if (needsText && !text) throw new Error('A text is required.');
  const max = action === 'private_reply' ? PRIVATE_REPLY_MAX : TEXT_MAX;
  if (text.length > max) {
    throw new Error(`The text can be at most ${max} characters.`);
  }

  if (action === 'comment_on_post') {
    if (row.kind !== 'comment_thread') {
      throw new Error(
        'comment_on_post only applies to a comment thread on a post.',
      );
    }
    return { detail, action, node: null, text };
  }

  const commentId = uuidArg(args.commentId, 'commentId');
  const node = findComment(detail.comments, commentId);
  if (!node) throw new Error('No comment with that id in this conversation.');
  const flag: keyof CommentActions =
    action === 'reply'
      ? 'reply'
      : action === 'like' || action === 'unlike'
        ? 'like'
        : action === 'hide' || action === 'unhide'
          ? 'hide'
          : action === 'delete'
            ? 'delete'
            : 'privateReply';
  commentFlag(node, flag);
  return { detail, action, node, text };
}

function commentSummary(p: PreparedComment): string {
  const platform = p.detail.row.platform;
  const where = platformName(platform);
  if (p.action === 'comment_on_post') {
    return `Post this comment on your ${where} post:\n"${quote(p.text)}"`;
  }
  const node = p.node!;
  const whose = authorOf(platform, node);
  // Their words are quoted only where they may reach the model (not Threads).
  const theirText =
    !node.fromMe && isThreadsOrUnknown(platform)
      ? ''
      : node.text
        ? ` "${quote(node.text, 80)}"`
        : '';
  switch (p.action) {
    case 'reply':
      return `Reply on ${where} to ${whose} comment${theirText}:\n"${quote(p.text)}"`;
    case 'private_reply':
      return `Send a private ${where} message to the author of ${whose} comment${theirText}:\n"${quote(p.text)}"`;
    case 'hide':
      return `Hide ${whose} comment${theirText} on ${where}. A hidden comment stays visible to the person who wrote it.`;
    case 'unhide':
      return `Show ${whose} comment${theirText} on ${where} again.`;
    case 'delete':
      return `Delete ${whose} comment${theirText} on ${where}? It is removed from the platform and cannot be undone.`;
    default:
      return `${p.action} ${whose} comment on ${where}.`;
  }
}

/**
 * Outward inbox tools, keyed by the conversation id every inbox read
 * returns, on every platform at once.
 *
 *  - inbox_reply: R2, typed "yes" allowed on a bridge, follows the user's
 *    confirm setting. The reply window, the platform's launch gate and
 *    WhatsApp messaging health are checked before the card AND again when
 *    the approved send runs; the send carries the composer's collision guard
 *    (`typingStartedAt`).
 *  - inbox_message: react R1; edit R2; delete R2, always a card, web only.
 *  - inbox_comment: like R1; reply / comment_on_post / private_reply R2
 *    typed-yes; hide / unhide R2; delete R2, always a card, web only.
 *
 * The older per-platform send_* tools stay as they are, so nothing that
 * relies on them regresses.
 */
export function createInboxReplyTools(
  deps: InboxActionDeps,
): AgentToolDefinition[] {
  const replyPolicy: ToolPolicy = {
    access: 'inbox:reply',
    risk: 'R2',
    bridge: 'typed-yes',
    features: [INBOX],
    confirm: async (args, ctx) => ({
      summary: replySummary(await prepareReply(deps, args, ctx)),
      yesLabel: 'Yes, send it',
    }),
  };

  const messagePolicies: Record<string, ToolPolicy> = {
    react: { access: 'inbox:reply', risk: 'R1', features: [INBOX] },
    edit: {
      access: 'inbox:reply',
      risk: 'R2',
      features: [INBOX],
      confirm: async (args, ctx) => {
        const { detail, entry } = await prepareMessage(deps, args, ctx);
        return {
          summary: `Edit your ${platformName(detail.row.platform)} message to ${recipientOf(detail.row)}\nfrom "${quote(entry.text, 80)}"\nto "${quote(str(args.text))}"`,
          yesLabel: 'Yes, edit it',
        };
      },
    },
    delete: {
      access: 'inbox:reply',
      risk: 'R2',
      alwaysConfirm: true,
      bridge: 'web-only',
      features: [INBOX],
      confirm: async (args, ctx) => {
        const { detail, entry } = await prepareMessage(deps, args, ctx);
        const what = entry.text ? ` "${quote(entry.text, 80)}"` : '';
        return {
          summary: `Delete your ${platformName(detail.row.platform)} message${what} to ${recipientOf(detail.row)}? It is removed for them too and cannot be undone.`,
          yesLabel: 'Yes, delete it',
        };
      },
    },
  };

  const commentConfirm: ToolPolicy['confirm'] = async (args, ctx) => {
    const p = await prepareComment(deps, args, ctx);
    const yes: Record<string, string> = {
      reply: 'Yes, reply',
      comment_on_post: 'Yes, post it',
      private_reply: 'Yes, send it',
      hide: 'Yes, hide it',
      unhide: 'Yes, show it',
      delete: 'Yes, delete it',
    };
    return { summary: commentSummary(p), yesLabel: yes[p.action] ?? 'Yes' };
  };
  const commentPolicy = (args: Record<string, unknown>): ToolPolicy => {
    const base = {
      access: 'inbox:reply' as const,
      features: [INBOX],
    };
    switch (args.action) {
      case 'like':
      case 'unlike':
        return { ...base, risk: 'R1' };
      case 'reply':
      case 'comment_on_post':
      case 'private_reply':
        return {
          ...base,
          risk: 'R2',
          bridge: 'typed-yes',
          confirm: commentConfirm,
        };
      case 'delete':
        return {
          ...base,
          risk: 'R2',
          alwaysConfirm: true,
          bridge: 'web-only',
          confirm: commentConfirm,
        };
      default:
        // hide / unhide, and anything unknown: carded, approved on the web.
        return {
          ...base,
          risk: 'R2',
          bridge: 'web-only',
          confirm: commentConfirm,
        };
    }
  };

  return [
    {
      name: 'inbox_reply',
      description:
        'Reply in an inbox conversation on ANY platform (WhatsApp, Telegram, Instagram, Facebook, Discord, Bluesky, Mastodon…), addressed by its conversationId from inbox_find / list_conversations. Sends text, files (from the library or an https link), a contact card or a location (WhatsApp and Telegram only), optionally as a reply to one message. For a mention, it answers the mention. For comments on a post use inbox_comment.\n\n' +
        "ALWAYS read the conversation (get_conversation) before replying. The app shows the user a card with exactly what will be sent; end your turn after calling it. It is refused when the platform's 24-hour reply window has closed (WhatsApp then needs whatsapp_template_send) or when a teammate replied after you drafted — say so plainly and do not retry blindly.",
      inputSchema: {
        conversationId: z.string().describe('The conversation id (a uuid).'),
        text: z
          .string()
          .max(TEXT_MAX)
          .optional()
          .describe(
            'The message text. May be empty only when sending a file, a contact card or a location.',
          ),
        media: MEDIA_SCHEMA.describe('Files to attach (up to 10).'),
        contact: z
          .object({
            name: z.string(),
            phones: z.array(z.string()).min(1).max(5),
            emails: z.array(z.string()).max(5).optional(),
          })
          .optional()
          .describe(
            'Send a contact card instead of text (WhatsApp, Telegram).',
          ),
        location: z
          .object({
            latitude: z.number(),
            longitude: z.number(),
            name: z.string().optional(),
            address: z.string().optional(),
          })
          .optional()
          .describe('Send a location instead of text (WhatsApp, Telegram).'),
        replyToMessageId: z
          .string()
          .optional()
          .describe(
            'A message id from get_conversation to reply to (direct messages).',
          ),
        [CARD_RAISED_AT]: z.string().optional().describe(CARD_RAISED_AT_HINT),
      },
      policy: replyPolicy,
      handler: async (args, ctx) => {
        const p = await prepareReply(deps, args, ctx);
        const row = p.detail.row;
        const typingStartedAt = typingStartedAtOf(args, ctx);
        await withCollisionGuard<unknown>(() =>
          p.mentionItemId
            ? deps.inbox.reply(
                ctx.workspaceId,
                ctx.userId,
                p.mentionItemId,
                p.text,
                {
                  ...(typingStartedAt ? { typingStartedAt } : {}),
                },
              )
            : deps.inbox.sendDm(
                ctx.workspaceId,
                ctx.userId,
                row.threadKey,
                p.text,
                p.attachments.length ? p.attachments : undefined,
                {
                  ...(typingStartedAt ? { typingStartedAt } : {}),
                  ...(p.replyTo ? { replyToItemId: p.replyTo.id } : {}),
                  ...(p.contact ? { contact: p.contact } : {}),
                  ...(p.location ? { location: p.location } : {}),
                },
              ),
        );
        return {
          ok: true,
          sent: true,
          conversationId: row.id,
          platform: row.platform,
          to: p.recipient,
        };
      },
    },

    {
      name: 'inbox_message',
      description:
        'Act on one message in a direct-message conversation: react with an emoji (or remove your reaction with an empty emoji), edit the text of a message YOU sent (Telegram, Discord, Mastodon, Slack), or delete a message you sent. Message ids come from get_conversation. Edit and delete show the user a card first; delete is always confirmed in the web app.',
      inputSchema: {
        action: z.enum(['react', 'edit', 'delete']),
        conversationId: z.string().describe('The conversation id (a uuid).'),
        messageId: z.string().describe('The message id (a uuid).'),
        emoji: z
          .string()
          .optional()
          .describe('react: one emoji; empty removes your reaction.'),
        text: z
          .string()
          .max(TEXT_MAX)
          .optional()
          .describe('edit: the new text.'),
      },
      policy: (args) =>
        messagePolicies[String(args.action)] ?? messagePolicies.delete,
      handler: async (args, ctx) => {
        const { detail, entry } = await prepareMessage(deps, args, ctx);
        const threadKey = detail.row.threadKey;
        if (args.action === 'react') {
          const emoji = str(args.emoji);
          await deps.inbox.reactToDm(
            ctx.workspaceId,
            ctx.userId,
            threadKey,
            entry.id,
            emoji || null,
          );
          return { ok: true, reacted: emoji || null };
        }
        if (args.action === 'edit') {
          await deps.inbox.editDm(
            ctx.workspaceId,
            ctx.userId,
            threadKey,
            entry.id,
            str(args.text),
          );
          return { ok: true, edited: true };
        }
        await deps.inbox.deleteDm(ctx.workspaceId, ctx.userId, entry.id);
        return { ok: true, deleted: true };
      },
    },

    {
      name: 'inbox_comment',
      description:
        'Act on comments in a comment-thread or mention conversation: reply to one comment, comment on the post itself (comment_on_post), like / unlike, hide / unhide, delete, or send the commenter a private message (private_reply, Facebook and Instagram). Comment ids come from get_conversation. Each comment says which actions the platform allows; a refused one comes back with the reason. Everything except like shows the user a card first; delete is always confirmed in the web app.',
      inputSchema: {
        action: z.enum(COMMENT_ACTIONS),
        conversationId: z.string().describe('The conversation id (a uuid).'),
        commentId: z
          .string()
          .optional()
          .describe('The comment id (a uuid). Not used by comment_on_post.'),
        text: z
          .string()
          .max(TEXT_MAX)
          .optional()
          .describe(
            'reply, comment_on_post, private_reply (max 1000): the text.',
          ),
        [CARD_RAISED_AT]: z.string().optional().describe(CARD_RAISED_AT_HINT),
      },
      policy: commentPolicy,
      handler: async (args, ctx) => {
        const p = await prepareComment(deps, args, ctx);
        const ws = ctx.workspaceId;
        const node = p.node;
        switch (p.action) {
          case 'comment_on_post':
            await deps.inbox.commentOnPost(
              ws,
              ctx.userId,
              p.detail.row.threadKey,
              p.text,
            );
            return { ok: true, commented: true };
          case 'reply': {
            const typingStartedAt = typingStartedAtOf(args, ctx);
            await withCollisionGuard(() =>
              deps.inbox.reply(ws, ctx.userId, node!.id, p.text, {
                ...(typingStartedAt ? { typingStartedAt } : {}),
              }),
            );
            return { ok: true, replied: true, commentId: node!.id };
          }
          case 'like':
          case 'unlike':
            await deps.comments.like(
              ws,
              node!.id,
              ctx.userId,
              p.action === 'like',
            );
            return { ok: true, liked: p.action === 'like' };
          case 'hide':
          case 'unhide':
            await deps.comments.hide(
              ws,
              node!.id,
              ctx.userId,
              p.action === 'hide',
            );
            return { ok: true, hidden: p.action === 'hide' };
          case 'delete':
            await deps.comments.delete(ws, node!.id, ctx.userId);
            return { ok: true, deleted: true };
          case 'private_reply':
            await deps.comments.privateReply(ws, node!.id, ctx.userId, p.text);
            return { ok: true, sentPrivately: true };
        }
      },
    },
  ];
}

/** The conversation and the message a message action targets, checked. */
async function prepareMessage(
  deps: InboxActionDeps,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<{ detail: ConversationDetail; entry: MessageEntry }> {
  const action = args.action;
  if (action !== 'react' && action !== 'edit' && action !== 'delete') {
    throw new Error('action must be react, edit or delete.');
  }
  const detail = await loadConversation(deps, ctx, args.conversationId);
  if (detail.row.kind !== 'dm') {
    throw new Error(
      'Message actions apply to direct messages. For comments use inbox_comment.',
    );
  }
  await assertPlatformOpen(deps, ctx, detail.row.platform);
  const entry = messageIn(detail, uuidArg(args.messageId, 'messageId'));
  if (!entry) throw new Error('No message with that id in this conversation.');
  if (action === 'edit') {
    if (entry.canEdit !== true) {
      throw new Error(
        'Only your own text messages on Telegram, Discord, Mastodon or Slack can be edited.',
      );
    }
    const text = str(args.text);
    if (!text) throw new Error('The new text is required.');
    if (text.length > TEXT_MAX) {
      throw new Error(`A message can be at most ${TEXT_MAX} characters.`);
    }
  }
  if (action === 'delete' && (entry.from !== 'me' || !entry.canDelete)) {
    throw new Error(
      'Only a message you sent can be deleted, and this one cannot.',
    );
  }
  return { detail, entry };
}
