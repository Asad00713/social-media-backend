import { and, eq, or, sql } from 'drizzle-orm';
import type { DbOrTx } from '../../../drizzle/db';
import {
  inboxItems,
  type InboxItem,
} from '../../../drizzle/schema/inbox.schema';
import type { TimelineEntry } from '../dto/contract';
import { platformAliasesOf, replyToOf } from './timeline-entry';

type MessageEntry = Extract<TimelineEntry, { kind: 'message' }>;

/**
 * The quote of the message one dm answers, loaded for a single entry (the
 * send response and the realtime append) and built exactly as the timeline
 * builds it, so all three show the same strip.
 *
 * `undefined` (no lookup) when the entry would carry no quote anyway. The
 * parent is looked up in the same workspace, channel and conversation only,
 * by its platform id or by an alias of its send (`metadata.platformAliases`,
 * one row standing for several platform messages); a row stored under the id
 * itself wins over an alias. One that is not there is `null`. The channel and
 * conversation narrow the scan to one thread, so the alias test needs no index.
 */
export async function loadDmReplyTo(
  db: DbOrTx,
  workspaceId: string,
  item: InboxItem,
): Promise<MessageEntry['replyTo']> {
  const none = new Map<string, InboxItem>();
  const bare = replyToOf(item, none, item.platform);
  const parentId = item.platformParentId;
  if (bare === undefined || !parentId || !item.conversationId) return bare;
  const parent = await db.query.inboxItems.findFirst({
    where: and(
      eq(inboxItems.workspaceId, workspaceId),
      eq(inboxItems.channelId, item.channelId),
      eq(inboxItems.conversationId, item.conversationId),
      eq(inboxItems.type, 'dm'),
      or(
        eq(inboxItems.platformItemId, parentId),
        sql`${inboxItems.metadata}->'platformAliases' @> jsonb_build_array(${parentId}::text)`,
      ),
    ),
    orderBy: [sql`(${inboxItems.platformItemId} = ${parentId}) desc`],
  });
  // Belt and braces: a row of another thread, or one that does not stand
  // for this id, never quotes.
  const matches =
    !!parent &&
    parent.workspaceId === workspaceId &&
    parent.channelId === item.channelId &&
    parent.conversationId === item.conversationId &&
    (parent.platformItemId === parentId ||
      platformAliasesOf(parent.metadata).includes(parentId));
  return replyToOf(
    item,
    matches ? new Map([[parentId, parent]]) : none,
    item.platform,
  );
}
