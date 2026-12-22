// Messenger and Instagram reaction webhooks (`message_reactions`):
//   { sender: { id }, recipient: { id }, timestamp,
//     reaction: { mid, action: 'react' | 'unreact', emoji?, reaction? } }
// Docs: developers.facebook.com/docs/messenger-platform/reference/webhook-events/message-reactions
//
// Hand-rolled on purpose (no package applies): it reads Meta's own payload.

/** Meta's reaction labels, for an event that names one and carries no emoji. */
const EMOJI_OF_LABEL: Record<string, string> = {
  like: '👍',
  dislike: '👎',
  love: '❤️',
  smile: '😆',
  haha: '😆',
  wow: '😮',
  sad: '😢',
  angry: '😠',
};

export interface MetaReaction {
  /** The message reacted to. */
  mid: string;
  /** Who reacted (PSID / IGSID, or the Page / IG account itself). */
  senderId: string;
  /** The emoji; null when the reaction was taken away (`unreact`). */
  emoji: string | null;
}

const filled = (v: unknown): v is string =>
  typeof v === 'string' && v.trim() !== '';

/**
 * The reaction a Meta messaging event carries, or null when it carries none
 * (a message, a read receipt) or cannot be read: no target, no sender, an
 * unknown action, or a `react` with neither an emoji nor a known label.
 */
export function metaReactionOf(event: unknown): MetaReaction | null {
  if (typeof event !== 'object' || event === null) return null;
  const e = event as {
    sender?: { id?: unknown };
    reaction?: unknown;
  };
  const r = e.reaction;
  if (typeof r !== 'object' || r === null) return null;
  const { mid, action, emoji, reaction } = r as Record<string, unknown>;
  const senderId = e.sender?.id;
  if (!filled(mid) || !filled(senderId)) return null;
  if (action === 'unreact') return { mid, senderId, emoji: null };
  if (action !== 'react') return null;
  if (filled(emoji)) return { mid, senderId, emoji };
  const label = typeof reaction === 'string' ? reaction.toLowerCase() : '';
  const fromLabel = EMOJI_OF_LABEL[label];
  return fromLabel ? { mid, senderId, emoji: fromLabel } : null;
}
