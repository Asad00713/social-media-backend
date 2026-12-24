// Hand-rolled on purpose: this is our own locked, capped write SQL and our own
// keyset list. The advisory lock is what makes the capped INSERT atomic, and the
// COALESCE in applyMerges repeats the no-overwrite rule so a TS bug still
// cannot replace data.

import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  isNull,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import { inboxConversations } from '../../drizzle/schema/inbox-conversations.schema';
import {
  contacts,
  type Contact,
  type ContactSource,
} from '../../drizzle/schema/contacts.schema';
import { whatsappContactConsents } from '../../drizzle/schema/whatsapp-contact-consents.schema';
import { likeContains } from '../whatsapp-new-message/new-message.queries';
import { contactError } from './contact-errors';
import type { ContactsCursor } from './lib/contacts-cursor';
import type { ExistingContact } from './lib/contact-merge';
import {
  CONTACT_CAP,
  phoneSearchDigits,
  type CleanContact,
} from './lib/contact-rules';

export type Tx = Parameters<Parameters<DbType['transaction']>[0]>[0];

export interface ContactInsert extends CleanContact {
  source: ContactSource;
  createdByUserId: string | null;
}

// A `type`, not an `interface`: execute<T> needs an index signature.
type ContactRow = {
  id: string;
  name: string | null;
  phone_e164: string | null;
  email: string | null;
  tags: string[];
};

const toExisting = (r: ContactRow): ExistingContact => ({
  id: r.id,
  name: r.name,
  phoneE164: r.phone_e164,
  email: r.email,
  tags: r.tags,
});

const lockOf = (workspaceId: string) =>
  sql`hashtextextended('contacts|' || ${workspaceId}::text, 0)`;

/** Serialises every contact write of a workspace until the transaction ends. */
export async function lockContacts(tx: Tx, workspaceId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockOf(workspaceId)})`);
}

/** Takes the same lock if it is free; false means another writer holds it. */
export async function tryLockContacts(
  tx: Tx,
  workspaceId: string,
): Promise<boolean> {
  const res = await tx.execute<{ locked: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock(${lockOf(workspaceId)}) AS locked`,
  );
  return res.rows[0]?.locked === true;
}

/**
 * Every tag in use in the workspace: lower-case key -> a stored casing. When a
 * tag exists in two casings, the one on the earliest-created contact wins, so
 * the answer does not depend on row order.
 */
export async function knownTags(
  tx: Tx,
  workspaceId: string,
): Promise<Map<string, string>> {
  const res = await tx.execute<{ tag: string }>(sql`
    SELECT u.tag
      FROM contacts c
     CROSS JOIN LATERAL unnest(c.tags) WITH ORDINALITY AS u(tag, n)
     WHERE c.workspace_id = ${workspaceId}::uuid
     ORDER BY c.created_at, c.id, u.n
  `);
  const out = new Map<string, string>();
  for (const { tag } of res.rows) {
    const key = tag.toLowerCase();
    if (!out.has(key)) out.set(key, tag);
  }
  return out;
}

/** The workspace's contacts holding any of these E.164 phones or emails (any case). */
export async function findMatches(
  tx: Tx,
  workspaceId: string,
  phones: string[],
  emails: string[],
): Promise<ExistingContact[]> {
  if (phones.length === 0 && emails.length === 0) return [];
  // Lists travel as one JSON parameter each: drizzle would spread a JS array
  // into a comma list, which Postgres cannot read as one array.
  const phoneList = JSON.stringify(phones);
  const emailList = JSON.stringify(emails.map((e) => e.toLowerCase()));
  const res = await tx.execute<ContactRow>(sql`
    SELECT id, name, phone_e164, email, tags FROM contacts
     WHERE workspace_id = ${workspaceId}::uuid
       AND (phone_e164 IN (SELECT jsonb_array_elements_text(${phoneList}::jsonb))
            OR lower(email) IN (SELECT jsonb_array_elements_text(${emailList}::jsonb)))
  `);
  return res.rows.map(toExisting);
}

/**
 * Inserts the rows only if the whole batch fits under the cap, in one
 * statement. It takes the workspace lock itself (re-entrant within one
 * transaction, so a caller that already locked pays nothing): the lock is what
 * stops two writers from each counting before the other commits. A batch that
 * would cross the cap inserts nothing and throws CONTACT_LIMIT with the room left.
 */
export async function insertWithinCap(
  tx: Tx,
  workspaceId: string,
  rows: ContactInsert[],
): Promise<
  Array<{ id: string; phoneE164: string | null; email: string | null }>
> {
  if (rows.length === 0) return [];
  await lockContacts(tx, workspaceId);
  const payload = JSON.stringify(
    rows.map((r) => ({
      name: r.name,
      phone: r.phoneE164,
      email: r.email,
      tags: r.tags,
      source: r.source,
      created_by: r.createdByUserId,
    })),
  );
  const res = await tx.execute<{
    id: string;
    phone_e164: string | null;
    email: string | null;
  }>(sql`
    INSERT INTO contacts
      (workspace_id, name, phone_e164, email, tags, source, created_by_user_id)
    SELECT ${workspaceId}::uuid, r.name, r.phone, r.email, r.tags, r.source,
           r.created_by
      FROM jsonb_to_recordset(${payload}::jsonb)
           AS r(name text, phone text, email text, tags text[], source text,
                created_by uuid)
     WHERE (SELECT count(*) FROM contacts
             WHERE workspace_id = ${workspaceId}::uuid)
           + ${rows.length}::int <= ${CONTACT_CAP}::int
    RETURNING id, phone_e164, email
  `);
  if (res.rows.length === 0) {
    const count = await countContacts(tx, workspaceId);
    throw contactError('CONTACT_LIMIT', {
      remaining: Math.max(0, CONTACT_CAP - count),
    });
  }
  return res.rows.map((r) => ({
    id: r.id,
    phoneE164: r.phone_e164,
    email: r.email,
  }));
}

/**
 * Applies planned merges. The name, phone and email are COALESCE(stored,
 * given): they can fill an empty field and can never replace one. Tags are
 * written as given (the planner already unioned them).
 */
export async function applyMerges(
  tx: Tx,
  workspaceId: string,
  rows: ExistingContact[],
): Promise<void> {
  if (rows.length === 0) return;
  const payload = JSON.stringify(
    rows.map((r) => ({
      id: r.id,
      name: r.name,
      phone: r.phoneE164,
      email: r.email,
      tags: r.tags,
    })),
  );
  await tx.execute(sql`
    UPDATE contacts c
       SET name = COALESCE(c.name, v.name),
           phone_e164 = COALESCE(c.phone_e164, v.phone),
           email = COALESCE(c.email, v.email),
           tags = v.tags,
           updated_at = now()
      FROM jsonb_to_recordset(${payload}::jsonb)
           AS v(id uuid, name text, phone text, email text, tags text[])
     WHERE c.id = v.id AND c.workspace_id = ${workspaceId}::uuid
  `);
}

/**
 * Remembers which contacts a file brought in or matched, so a WhatsApp campaign
 * can go to "the people of this file". Runs after the rows are saved, and reads
 * a row the way planBatch does: by phone first, by email only when no contact
 * has that phone.
 */
export async function recordImportMembers(
  tx: Tx,
  workspaceId: string,
  importId: string,
  rows: CleanContact[],
): Promise<void> {
  if (rows.length === 0) return;
  const payload = JSON.stringify(
    rows.map((r) => ({ phone: r.phoneE164, email: r.email })),
  );
  await tx.execute(sql`
    INSERT INTO contact_import_members (import_id, contact_id)
    SELECT DISTINCT ${importId}::uuid, COALESCE(p.id, e.id)
      FROM jsonb_to_recordset(${payload}::jsonb) AS r(phone text, email text)
      LEFT JOIN contacts p
        ON p.workspace_id = ${workspaceId}::uuid AND p.phone_e164 = r.phone
      LEFT JOIN contacts e
        ON e.workspace_id = ${workspaceId}::uuid AND lower(e.email) = lower(r.email)
     WHERE COALESCE(p.id, e.id) IS NOT NULL
    ON CONFLICT DO NOTHING
  `);
}

export async function countContacts(
  tx: Tx | DbType,
  workspaceId: string,
): Promise<number> {
  const res = await tx.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM contacts
     WHERE workspace_id = ${workspaceId}::uuid
  `);
  return Number(res.rows[0]?.n ?? 0);
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export interface ContactFilter {
  /** A search box term: name or email contains it, or the phone's digits do. */
  q?: string;
  /** Every one of these tags (AND). */
  tags?: string[];
}

export interface ListedContact {
  contact: Contact;
  /** `lower(name)` as SQL printed it: what the next page's cursor carries. */
  sortKey: string | null;
  /** WhatsApp channels of the workspace with a consent row for this contact. */
  agreed: number;
}

/** The ints as one comma list for an `IN (...)`: each is its own parameter. */
const intList = (ids: number[]) =>
  sql.join(
    ids.map((i) => sql`${i}`),
    sql`, `,
  );

/** A Postgres array literal, so a tag list travels as ONE parameter (`::text[]`). */
const textArray = (items: string[]): string =>
  `{${items.map((t) => `"${t.replace(/[\\"]/g, '\\$&')}"`).join(',')}}`;

function filterWhere(workspaceId: string, f: ContactFilter): SQL[] {
  const where: SQL[] = [eq(contacts.workspaceId, workspaceId)];
  const term = f.q?.trim() ?? '';
  if (term !== '') {
    const pattern = likeContains(term);
    const digits = phoneSearchDigits(term);
    const match = or(
      sql`${contacts.name} ILIKE ${pattern} ESCAPE '\\'`,
      sql`${contacts.email} ILIKE ${pattern} ESCAPE '\\'`,
      digits === ''
        ? undefined
        : sql`${contacts.phoneE164} LIKE ${`%${digits}%`}`,
    );
    if (match) where.push(match);
  }
  if (f.tags && f.tags.length > 0) {
    where.push(sql`${contacts.tags} @> ${textArray(f.tags)}::text[]`);
  }
  return where;
}

const orderByName = () =>
  [sql`lower(${contacts.name}) ASC NULLS LAST`, asc(contacts.id)] as const;

/**
 * One page of the list, ordered by `lower(name) ASC NULLS LAST, id ASC`, with
 * each contact's opt-in count read in the same statement. Fetches
 * `limit + 1` rows so the caller can tell whether a next page exists.
 */
export async function listContacts(
  db: DbType,
  workspaceId: string,
  f: ContactFilter & {
    cursor?: ContactsCursor;
    limit: number;
    waChannelIds: number[];
  },
): Promise<ListedContact[]> {
  const where = filterWhere(workspaceId, f);
  if (f.cursor) {
    const { key, id } = f.cursor;
    where.push(
      key === null
        ? sql`(${contacts.name} IS NULL AND ${contacts.id} > ${id}::uuid)`
        : sql`(lower(${contacts.name}) > ${key}::text
              OR (lower(${contacts.name}) = ${key}::text AND ${contacts.id} > ${id}::uuid)
              OR ${contacts.name} IS NULL)`,
    );
  }
  const agreed =
    f.waChannelIds.length === 0
      ? sql<number>`0`
      : sql<number>`(SELECT count(*)::int FROM whatsapp_contact_consents wcc
                      WHERE wcc.contact_key = substr(${contacts.phoneE164}, 2)
                        AND wcc.channel_id IN (${intList(f.waChannelIds)}))`;
  const rows = await db
    .select({
      ...getTableColumns(contacts),
      sortKey: sql<string | null>`lower(${contacts.name})`.as('sort_key'),
      agreed: agreed.as('agreed'),
    })
    .from(contacts)
    .where(and(...where))
    .orderBy(...orderByName())
    .limit(f.limit + 1);
  return rows.map(({ sortKey, agreed: n, ...contact }) => ({
    contact,
    sortKey,
    agreed: Number(n),
  }));
}

/** Every matching contact in list order (at most the cap), for the export. */
export async function exportContacts(
  db: DbType,
  workspaceId: string,
  f: ContactFilter,
): Promise<Contact[]> {
  return db
    .select()
    .from(contacts)
    .where(and(...filterWhere(workspaceId, f)))
    .orderBy(...orderByName());
}

export async function countListed(
  db: DbType,
  workspaceId: string,
  f: ContactFilter,
): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(contacts)
    .where(and(...filterWhere(workspaceId, f)));
  return Number(row?.n ?? 0);
}

/** The workspace's most used tags: by count, then by tag. */
export async function tagCounts(
  db: DbType,
  workspaceId: string,
  limit = 30,
): Promise<Array<{ tag: string; count: number }>> {
  const res = await db.execute<{ tag: string; count: number }>(sql`
    SELECT t AS tag, count(*)::int AS count
      FROM contacts, unnest(tags) t
     WHERE workspace_id = ${workspaceId}::uuid
     GROUP BY t
     ORDER BY count(*) DESC, t
     LIMIT ${limit}::int
  `);
  return res.rows.map((r) => ({ tag: r.tag, count: Number(r.count) }));
}

/** The contact's consent on each of these WhatsApp channels (those without one are absent). */
export async function consentsOf(
  db: DbType,
  channelIds: number[],
  phoneDigits: string,
) {
  if (channelIds.length === 0) return [];
  return db
    .select({
      channelId: whatsappContactConsents.channelId,
      consentedAt: whatsappContactConsents.consentedAt,
      source: whatsappContactConsents.source,
    })
    .from(whatsappContactConsents)
    .where(
      and(
        eq(whatsappContactConsents.contactKey, phoneDigits),
        sql`${whatsappContactConsents.channelId} IN (${intList(channelIds)})`,
      ),
    );
}

/**
 * The latest live WhatsApp chat with this number. The conversation list scopes
 * only by workspace and "not archived", so this does the same: no per-user rule.
 */
export async function latestChat(
  db: DbType,
  workspaceId: string,
  phoneDigits: string,
) {
  const [row] = await db
    .select({
      conversationId: inboxConversations.id,
      lastMessageText: inboxConversations.lastSnippet,
      lastMessageAt: inboxConversations.lastMessageAt,
    })
    .from(inboxConversations)
    .where(
      and(
        eq(inboxConversations.workspaceId, workspaceId),
        eq(inboxConversations.platform, 'whatsapp'),
        eq(inboxConversations.kind, 'dm'),
        eq(inboxConversations.isGroup, false),
        isNull(inboxConversations.archivedAt),
        sql`regexp_replace(${inboxConversations.threadKey}, '^.*:', '') = ${phoneDigits}`,
      ),
    )
    .orderBy(
      desc(inboxConversations.lastMessageAt),
      desc(inboxConversations.id),
    )
    .limit(1);
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Suppressions: numbers removed on purpose, which the mirror must not re-add
// ---------------------------------------------------------------------------

/** The longest E.164 (`+` and 15 digits): the width of contact_suppressions. */
const E164_MAX = 16;

/**
 * Records that the workspace removed these phones on purpose (a delete, or an
 * edit that changed or cleared the phone), so insertKnownPeople never puts
 * them back. Null and over-long values are skipped; a repeat is a no-op. Runs
 * in the caller's transaction, under its workspace lock.
 */
export async function suppressPhones(
  tx: Tx,
  workspaceId: string,
  phones: Array<string | null>,
): Promise<void> {
  const list = [
    ...new Set(
      phones.filter(
        (p): p is string => p !== null && p !== '' && p.length <= E164_MAX,
      ),
    ),
  ];
  if (list.length === 0) return;
  await tx.execute(sql`
    INSERT INTO contact_suppressions (workspace_id, phone_e164)
    SELECT ${workspaceId}::uuid, p
      FROM jsonb_array_elements_text(${JSON.stringify(list)}::jsonb) AS t(p)
    ON CONFLICT (workspace_id, phone_e164) DO NOTHING
  `);
}

/**
 * Lifts the suppression of these phones: the user saved the number again on
 * purpose (a manual add, an edit to it, or an import row with it). Call it
 * after the write: only a phone a contact of the workspace now holds is
 * lifted, so an import row whose phone was not kept (its contact already had
 * another) leaves the suppression in place.
 */
export async function liftSuppressions(
  tx: Tx,
  workspaceId: string,
  phones: Array<string | null>,
): Promise<void> {
  const list = [
    ...new Set(phones.filter((p): p is string => p !== null && p !== '')),
  ];
  if (list.length === 0) return;
  await tx.execute(sql`
    DELETE FROM contact_suppressions s
     WHERE s.workspace_id = ${workspaceId}::uuid
       AND s.phone_e164 IN (SELECT jsonb_array_elements_text(${JSON.stringify(list)}::jsonb))
       AND EXISTS (SELECT 1 FROM contacts c
                    WHERE c.workspace_id = ${workspaceId}::uuid
                      AND c.phone_e164 = s.phone_e164)
  `);
}

/**
 * Mirrors the numbers the workspace already talks to (Business-app contacts
 * and WhatsApp DM chats) into contacts. It only ever inserts: an existing
 * phone is left exactly as it is, a suppressed phone (deleted or edited away
 * on purpose) is never re-added, and the cap is in the statement itself. A
 * name is cut to the column's 255 characters, so one long chat name cannot
 * fail the statement. The caller holds the workspace lock. Returns the rows
 * inserted.
 */
export async function insertKnownPeople(
  tx: Tx,
  workspaceId: string,
): Promise<number> {
  const res = await tx.execute(sql`
    INSERT INTO contacts (workspace_id, name, phone_e164, source)
    SELECT ${workspaceId}::uuid, k.name, k.phone, k.source FROM (
      SELECT DISTINCT ON (phone) phone, name, source FROM (
        SELECT '+' || wc.wa_id AS phone,
               left(NULLIF(btrim(wc.full_name), ''), 255) AS name,
               'business_app' AS source, 0 AS pri, wc.updated_at AS at
          FROM whatsapp_contacts wc
          JOIN social_media_channels ch ON ch.id = wc.channel_id
         WHERE ch.workspace_id = ${workspaceId}::uuid
           AND wc.removed_at IS NULL
           AND wc.wa_id ~ '^[1-9][0-9]{6,14}$'
        UNION ALL
        SELECT '+' || regexp_replace(ic.thread_key, '^.*:', ''),
               left(NULLIF(btrim(ic.participant_name), ''), 255),
               'inbox', 1, ic.last_message_at
          FROM inbox_conversations ic
         WHERE ic.workspace_id = ${workspaceId}::uuid
           AND ic.platform = 'whatsapp' AND ic.kind = 'dm' AND ic.is_group = false
           AND regexp_replace(ic.thread_key, '^.*:', '') ~ '^[1-9][0-9]{6,14}$'
      ) s
      ORDER BY phone, (name IS NULL), pri, at DESC NULLS LAST
    ) k
    WHERE NOT EXISTS (SELECT 1 FROM contacts x
                       WHERE x.workspace_id = ${workspaceId}::uuid
                         AND x.phone_e164 = k.phone)
      AND NOT EXISTS (SELECT 1 FROM contact_suppressions s
                       WHERE s.workspace_id = ${workspaceId}::uuid
                         AND s.phone_e164 = k.phone)
    ORDER BY k.phone
    LIMIT GREATEST(0, ${CONTACT_CAP}::int
                      - (SELECT count(*) FROM contacts
                          WHERE workspace_id = ${workspaceId}::uuid))
    ON CONFLICT (workspace_id, phone_e164) WHERE phone_e164 IS NOT NULL DO NOTHING
  `);
  return res.rowCount ?? 0;
}
