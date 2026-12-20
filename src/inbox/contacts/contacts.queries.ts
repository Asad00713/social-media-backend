// Hand-rolled on purpose: this is our own locked, capped write SQL. The
// advisory lock is what makes the capped INSERT atomic, and the COALESCE in
// applyMerges repeats the no-overwrite rule so a TS bug still cannot replace data.

import { sql } from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import type { ContactSource } from '../../drizzle/schema/contacts.schema';
import { contactError } from './contact-errors';
import type { ExistingContact } from './lib/contact-merge';
import { CONTACT_CAP, type CleanContact } from './lib/contact-rules';

export type Tx = Parameters<Parameters<DbType['transaction']>[0]>[0];

export interface ContactInsert extends CleanContact {
  source: ContactSource;
  createdByUserId: string | null;
}

interface ContactRow {
  id: string;
  name: string | null;
  phone_e164: string | null;
  email: string | null;
  tags: string[];
}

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
