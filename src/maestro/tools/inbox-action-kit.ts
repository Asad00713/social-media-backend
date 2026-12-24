import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type {
  CommentNode,
  ConversationDetail,
  ConversationRow,
} from '../../inbox/conversations/dto/contract';
import { replyWindowState } from '../../inbox/conversations/lib/reply-window';
import type { ToolContext } from '../maestro.types';
import type { InboxActionDeps } from './inbox-actions.deps';
import { CARD_RAISED_AT, type ToolFeature } from './tool-policy';
import {
  THREADS_CONVERSATION_LABEL,
  isThreadsOrUnknown,
} from './threads-filter';

/**
 * Shared pieces of the inbox action tools: loading a conversation inside the
 * caller's workspace, the launch gate its platform needs, the reply window,
 * WhatsApp messaging health, and the server-built card text.
 *
 * Every refusal is THROWN as a plain Error: before a card, gateTools lets it
 * through so no card is shown and the model relays the sentence; on a run,
 * runTool returns it as an error result.
 */

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How much of a message the card quotes. */
export const CARD_QUOTE_CHARS = 160;

export const NO_SUCH_CONVERSATION =
  'No conversation with that id in this workspace.';

export const INBOX: ToolFeature = { plan: 'inbox:use' };
export const WHATSAPP: ToolFeature = { launch: 'whatsapp' };

/** A tool argument as a trimmed string, or '' when it is not one. */
export function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** A uuid argument, or throws `what is required`. */
export function uuidArg(v: unknown, what: string): string {
  const id = str(v);
  if (!UUID_RE.test(id)) throw new Error(`${what} must be an id (a uuid).`);
  return id;
}

/** Display names of the platforms, for card text. */
const PLATFORM_NAME: Record<string, string> = {
  facebook: 'Facebook',
  instagram: 'Instagram',
  threads: 'Threads',
  youtube: 'YouTube',
  bluesky: 'Bluesky',
  mastodon: 'Mastodon',
  whatsapp: 'WhatsApp',
  telegram: 'Telegram',
  discord: 'Discord',
  slack: 'Slack',
};

export function platformName(platform: string): string {
  return PLATFORM_NAME[platform] ?? platform;
}

/**
 * Who a conversation is with, as a card may name them. A Threads (or
 * unknown-platform) person's name is Threads data and never reaches the
 * model — the card is part of the tool result the model reads.
 */
export function recipientOf(row: Pick<ConversationRow, 'platform' | 'title'>) {
  if (isThreadsOrUnknown(row.platform)) return THREADS_CONVERSATION_LABEL;
  return row.title?.trim() || 'this person';
}

/** One line, clipped to `limit` characters. */
export function quote(text: string, limit = CARD_QUOTE_CHARS): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > limit
    ? `${oneLine.slice(0, limit).trimEnd()}…`
    : oneLine;
}

/**
 * Load one conversation of the CALLER's workspace. Another workspace's id
 * fails exactly like an id that never existed.
 */
export async function loadConversation(
  deps: Pick<InboxActionDeps, 'detail'>,
  ctx: ToolContext,
  conversationId: unknown,
): Promise<ConversationDetail> {
  const id = uuidArg(conversationId, 'conversationId');
  try {
    return await deps.detail.getDetail(ctx.workspaceId, id, ctx.userId);
  } catch (err) {
    if (err instanceof NotFoundException || err instanceof ForbiddenException) {
      throw new Error(NO_SUCH_CONVERSATION);
    }
    throw err;
  }
}

/** The launch switch a platform's messaging sits behind, if any. */
export function launchFeatureOf(platform: string): ToolFeature | null {
  if (platform === 'whatsapp') return { launch: 'whatsapp' };
  if (platform === 'discord') return { launch: 'discord' };
  if (platform === 'slack') return { launch: 'slack' };
  return null;
}

/**
 * The launch gate for the conversation's platform, checked like the REST
 * route's guard would. A policy cannot declare it: the platform is only
 * known once the conversation is loaded.
 */
export async function assertPlatformOpen(
  deps: Pick<InboxActionDeps, 'features'>,
  ctx: ToolContext,
  platform: string,
): Promise<void> {
  const feature = launchFeatureOf(platform);
  if (!feature || !deps.features) return;
  const refusal = await deps.features.check([feature], ctx);
  if (refusal) throw new Error(refusal);
}

/**
 * Refuse a free-form send when the platform's reply window has closed.
 * Recomputed from `closesAt` at this moment, not read from the row's state,
 * so a card approved an hour later is checked against the real clock.
 */
export function assertReplyWindowOpen(
  row: Pick<ConversationRow, 'platform' | 'replyWindow'>,
  now: Date = new Date(),
): void {
  const closesAt = row.replyWindow.closesAt
    ? new Date(row.replyWindow.closesAt)
    : null;
  if (replyWindowState(closesAt, now) !== 'closed') return;
  const when = closesAt ? ` at ${closesAt.toISOString()}` : '';
  if (row.platform === 'whatsapp') {
    throw new Error(
      `The 24-hour WhatsApp reply window for this chat closed${when}. A normal message cannot be sent now — only an approved template can (whatsapp_template_send), and Meta charges for it. Nothing was sent.`,
    );
  }
  throw new Error(
    `${platformName(row.platform)} only allows replies within 24 hours of the person's last message, and that window closed${when}. You can reply once they write again. Nothing was sent.`,
  );
}

/** A warning line for a window that closes within the hour, else null. */
export function windowClosingNote(
  row: Pick<ConversationRow, 'replyWindow'>,
  now: Date = new Date(),
): string | null {
  const closesAt = row.replyWindow.closesAt
    ? new Date(row.replyWindow.closesAt)
    : null;
  return replyWindowState(closesAt, now) === 'closing'
    ? `The reply window closes at ${closesAt!.toISOString()}.`
    : null;
}

/**
 * WhatsApp messaging health, read before an outward WhatsApp send. A low
 * quality rating is a warning on the card, not a refusal; a failed read is
 * no warning (it must not block a reply).
 */
export async function whatsAppHealthNote(
  deps: Pick<InboxActionDeps, 'waNewMessage'>,
  ctx: ToolContext,
  platform: string,
  channelId: number,
): Promise<string | null> {
  if (platform !== 'whatsapp') return null;
  try {
    const health = await deps.waNewMessage.health(ctx.workspaceId, channelId);
    if (health.quality.level === 'low') {
      return 'This WhatsApp number has a LOW quality rating from Meta: more blocks or reports could limit it.';
    }
    if (health.quality.level === 'medium') {
      return 'This WhatsApp number has a medium quality rating from Meta.';
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The `typingStartedAt` of the web composer, for a send by Maestro: when the
 * card was raised (pinned by the server into the approved args), else when
 * the turn started. A teammate's reply after it refuses the send.
 */
export function typingStartedAtOf(
  args: Record<string, unknown>,
  ctx: ToolContext,
): Date | undefined {
  for (const raw of [args[CARD_RAISED_AT], ctx.turn?.startedAt]) {
    if (typeof raw !== 'string') continue;
    const at = new Date(raw);
    if (!Number.isNaN(at.getTime())) return at;
  }
  return undefined;
}

/**
 * Run a send, translating the composer's collision refusal (409
 * REPLIED_FIRST) into a sentence the user can act on.
 */
export async function withCollisionGuard<T>(
  send: () => Promise<T>,
): Promise<T> {
  try {
    return await send();
  } catch (err) {
    if (err instanceof ConflictException) {
      const body = err.getResponse() as {
        code?: string;
        reply?: { by?: { name?: string } | null; at?: string };
      };
      if (body?.code === 'REPLIED_FIRST') {
        const who = body.reply?.by?.name?.trim() || 'Someone';
        throw new Error(
          `${who} replied in this conversation after this message was drafted, so nothing was sent. Read the conversation again before replying.`,
        );
      }
    }
    throw err;
  }
}

/** Find a comment anywhere in a conversation's tree. */
export function findComment(
  nodes: CommentNode[] | null,
  id: string,
): CommentNode | null {
  for (const n of nodes ?? []) {
    if (n.id === id) return n;
    const inner = findComment(n.replies, id);
    if (inner) return inner;
  }
  return null;
}

/** The card's question: the summary, then each warning on its own line. */
export function cardText(
  summary: string,
  notes: (string | null | undefined)[],
): string {
  const extra = notes.filter((n): n is string => !!n);
  return extra.length ? `${summary}\n\n${extra.join('\n')}` : summary;
}

/** The zod description shared by every tool that receives the card time. */
export const CARD_RAISED_AT_HINT =
  'Set by the server on an approved card. Never set it yourself; it is ignored.';
