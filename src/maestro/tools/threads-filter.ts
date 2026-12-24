import { CHANNEL_CATEGORY } from '../../drizzle/schema/channels.schema';

/**
 * Threads data never reaches the model provider.
 *
 * Our Meta App Review disclosure for Threads says data obtained through the
 * Threads API is not sent to a third-party AI provider. Maestro's model runs
 * at Anthropic, so every tool result is filtered on the SERVER before it is
 * returned; nothing here relies on the model choosing not to look.
 *
 * ## The exact rule
 *
 * For a record whose platform is `threads` — or is missing or unrecognised,
 * which is treated as Threads (fail closed) — a tool result must NOT carry:
 *
 *  1. analytics, metrics or insights fetched from the platform: views, likes,
 *     replies/reposts/quotes counts, followers, reach, engagement — any number
 *     the platform reports about a post or an account;
 *  2. content written by other people: reply, comment and mention text, and
 *     the authors' names, handles and avatars.
 *
 * It MAY carry what is ours: the user's own posts (caption, schedule, status,
 * target list, published URL), the user's own connected account, and inbox
 * workflow state (conversation id, kind, status, unread count, assignee,
 * timestamps), so Maestro can still say "2 Threads conversations are waiting"
 * and link to them.
 *
 * Applied today in the inbox tools (list_conversations, get_conversation):
 * Threads comments/mentions are the only Threads-API data a tool returns.
 * No current tool returns platform analytics; a future analytics or insights
 * tool MUST pass its rows through `withoutThreadsAnalytics`.
 */

/** Platforms we recognise that are not Threads. */
const KNOWN_NON_THREADS: ReadonlySet<string> = new Set(
  Object.keys(CHANNEL_CATEGORY).filter((p) => p !== 'threads'),
);

/** What the model is told in place of withheld Threads content. */
export const THREADS_WITHHELD_NOTE =
  'Threads content is not shared with Maestro. The user can read it in the Inbox.';

/** The label used for a withheld Threads conversation. */
export const THREADS_CONVERSATION_LABEL = 'Threads conversation';

/**
 * True when data from this platform must be withheld: Threads, or a platform
 * we do not recognise (a new or misspelt value must not slip through).
 */
export function isThreadsOrUnknown(platform: unknown): boolean {
  if (typeof platform !== 'string') return true;
  return !KNOWN_NON_THREADS.has(platform.trim().toLowerCase());
}

/**
 * Drop every Threads (or unknown-platform) row from a list of analytics,
 * metrics or insights rows. Returns how many were withheld so the result can
 * say so instead of looking complete.
 */
export function withoutThreadsAnalytics<T>(
  rows: readonly T[],
  platformOf: (row: T) => unknown,
): { rows: T[]; withheld: number } {
  const kept = rows.filter((r) => !isThreadsOrUnknown(platformOf(r)));
  return { rows: kept, withheld: rows.length - kept.length };
}
