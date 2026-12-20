// The SQL reads of `WhatsAppNewMessageService`, kept apart so the service is
// the rules and this file is the queries.
//
// Hand-rolled on purpose (no package applies): our own tables and thread keys.

import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import type { SQL, SQLWrapper } from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import { contacts } from '../../drizzle/schema/contacts.schema';
import { inboxConversations } from '../../drizzle/schema/inbox-conversations.schema';
import { whatsappContacts } from '../../drizzle/schema/whatsapp-contacts.schema';

export const CONTACTS_LIMIT = 20;

/** The contact key of a WhatsApp thread key `<channelId>:<pnid>:<key>`. */
export const lastSegmentOf = (threadKey: string): string =>
  threadKey.slice(threadKey.lastIndexOf(':') + 1);

/** The same, in SQL, for filtering on it. */
const lastSegmentSql = sql<string>`regexp_replace(${inboxConversations.threadKey}, '^.*:', '')`;

/** `q` as a LIKE/ILIKE operand: `\`, `%` and `_` match themselves. */
export const likeContains = (q: string): string =>
  `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** A search box's filter: no filter for a blank `q`. */
export type ContactMatch = (
  name: SQLWrapper,
  number: SQLWrapper,
) => SQL | undefined;

/**
 * `q` matches the name anywhere (any case), or, when `q` has a digit, the
 * number's digits anywhere.
 */
export function contactMatch(q: string | undefined): ContactMatch {
  const query = q?.trim() ?? '';
  if (query === '') return () => undefined;
  const pattern = likeContains(query);
  const digits = query.replace(/\D/g, '');
  return (name, number) =>
    or(
      sql`${name} ILIKE ${pattern} ESCAPE '\\'`,
      digits ? sql`${number} LIKE ${`%${digits}%`}` : undefined,
    );
}

/** Every Business-app contact row of a number on a channel, removed ones too. */
export function contactRowsOfNumber(
  db: DbType,
  channelId: number,
  digits: string,
) {
  return db
    .select({
      userId: whatsappContacts.userId,
      fullName: whatsappContacts.fullName,
      removedAt: whatsappContacts.removedAt,
    })
    .from(whatsappContacts)
    .where(
      and(
        eq(whatsappContacts.channelId, channelId),
        or(
          eq(whatsappContacts.waId, digits),
          eq(whatsappContacts.contactKey, digits),
        ),
      ),
    );
}

/** The newest conversation (archived included) with one of these thread keys. */
export async function newestChatOf(
  db: DbType,
  workspaceId: string,
  channelId: number,
  threadKeys: string[],
) {
  const [chat] = await db
    .select({
      id: inboxConversations.id,
      threadKey: inboxConversations.threadKey,
      participantName: inboxConversations.participantName,
    })
    .from(inboxConversations)
    .where(
      and(
        eq(inboxConversations.workspaceId, workspaceId),
        eq(inboxConversations.channelId, channelId),
        inArray(inboxConversations.threadKey, threadKeys),
      ),
    )
    .orderBy(
      desc(inboxConversations.lastMessageAt),
      desc(inboxConversations.id),
    )
    .limit(1);
  return chat ?? null;
}

/** The channel's DM conversations (archived included), newest first. */
export function inboxChats(
  db: DbType,
  workspaceId: string,
  channelId: number,
  match: ContactMatch,
) {
  return db
    .select({
      id: inboxConversations.id,
      threadKey: inboxConversations.threadKey,
      name: inboxConversations.participantName,
    })
    .from(inboxConversations)
    .where(
      and(
        eq(inboxConversations.workspaceId, workspaceId),
        eq(inboxConversations.channelId, channelId),
        eq(inboxConversations.kind, 'dm'),
        match(inboxConversations.participantName, lastSegmentSql),
      ),
    )
    .orderBy(
      desc(inboxConversations.lastMessageAt),
      desc(inboxConversations.id),
    )
    .limit(CONTACTS_LIMIT);
}

/**
 * The workspace's saved contacts with a number, by name (nulls last). The
 * `inbox` and `business_app` rows are mirrors of people already searched as
 * chats and Business-app contacts, so they are left out.
 */
export function workspaceContacts(
  db: DbType,
  workspaceId: string,
  match: ContactMatch,
) {
  return db
    .select({
      id: contacts.id,
      name: contacts.name,
      phoneE164: contacts.phoneE164,
    })
    .from(contacts)
    .where(
      and(
        eq(contacts.workspaceId, workspaceId),
        isNotNull(contacts.phoneE164),
        notInArray(contacts.source, ['inbox', 'business_app']),
        match(contacts.name, contacts.phoneE164),
      ),
    )
    .orderBy(sql`lower(${contacts.name}) ASC NULLS LAST`, asc(contacts.id))
    .limit(CONTACTS_LIMIT);
}

/** The channel's live Business-app contacts with a number, by name (nulls last). */
export function savedContacts(
  db: DbType,
  channelId: number,
  match: ContactMatch,
) {
  return db
    .select({
      contactKey: whatsappContacts.contactKey,
      waId: whatsappContacts.waId,
      userId: whatsappContacts.userId,
      fullName: whatsappContacts.fullName,
    })
    .from(whatsappContacts)
    .where(
      and(
        eq(whatsappContacts.channelId, channelId),
        isNull(whatsappContacts.removedAt),
        isNotNull(whatsappContacts.waId),
        match(whatsappContacts.fullName, whatsappContacts.waId),
      ),
    )
    .orderBy(
      sql`${whatsappContacts.fullName} ASC NULLS LAST`,
      asc(whatsappContacts.contactKey),
    )
    .limit(CONTACTS_LIMIT);
}
