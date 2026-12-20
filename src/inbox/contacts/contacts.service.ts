// Adding, editing, deleting and bulk-tagging a workspace's contacts.
//
// Hand-rolled on purpose (no package applies): our own tables, caps and
// duplicate rules. Phone parsing is libphonenumber-js (via parseWhatsAppNumber).
//
// Every write runs in one transaction under the workspace's advisory lock, so
// the duplicate check and the cap cannot be raced. A delete, or an edit that
// changes or clears the phone, records the old phone in contact_suppressions in
// the same transaction, so the known-people mirror does not bring it back; a
// manual add or an edit to a number lifts that number's suppression.
//
// A database error's text carries its query parameters, so it is logged by
// name only and becomes a plain 500 (guardedDb); no name, phone or email is
// ever put in an exception message.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import { contacts, type Contact } from '../../drizzle/schema/contacts.schema';
import { validationFailed } from '../../whatsapp-templates/whatsapp-template-errors';
import { contactError, guardedDb } from './contact-errors';
import {
  findMatches,
  insertWithinCap,
  knownTags,
  liftSuppressions,
  lockContacts,
  suppressPhones,
  type Tx,
} from './contacts.queries';
import type { ContactDto } from './contacts.types';
import {
  canonicalTags,
  cleanManualContact,
  cleanTags,
  TAGS_MAX,
  toCountry,
} from './lib/contact-rules';
import type { ExistingContact } from './lib/contact-merge';

export function toContactDto(row: Contact): ContactDto {
  return {
    id: row.id,
    name: row.name,
    phone: row.phoneE164,
    email: row.email,
    tags: row.tags,
    source: row.source,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The ids as one JSON parameter: drizzle would spread a JS array into a comma list. */
const idList = (ids: string[]) =>
  sql`SELECT jsonb_array_elements_text(${JSON.stringify([...new Set(ids)])}::jsonb)::uuid`;

/** 409 CONTACT_EXISTS for the first match that is not `selfId`. */
function throwIfExists(matches: ExistingContact[], selfId?: string): void {
  const hit = matches.find((m) => m.id !== selfId);
  if (!hit) return;
  throw contactError('CONTACT_EXISTS', {
    contactId: hit.id,
    name: hit.name,
    phone: hit.phoneE164,
    email: hit.email,
  });
}

interface CreateInput {
  name?: string;
  phone?: string;
  email?: string;
  tags?: string[];
  defaultCountry?: string;
  source?: 'manual' | 'new_message';
}

interface UpdateInput {
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  tags?: string[];
  defaultCountry?: string;
}

@Injectable()
export class ContactsService {
  private readonly logger = new Logger(ContactsService.name);

  constructor(@Inject(DRIZZLE) private readonly db: DbType) {}

  async create(
    workspaceId: string,
    userId: string,
    i: CreateInput,
  ): Promise<ContactDto> {
    const cleaned = cleanManualContact(i, toCountry(i.defaultCountry));
    if (!cleaned.ok) throw validationFailed(cleaned.issues);
    const { contact } = cleaned;

    return this.guarded('create', workspaceId, () =>
      this.db.transaction(async (tx) => {
        await lockContacts(tx, workspaceId);
        throwIfExists(
          await findMatches(
            tx,
            workspaceId,
            contact.phoneE164 ? [contact.phoneE164] : [],
            contact.email ? [contact.email] : [],
          ),
        );
        const known = await knownTags(tx, workspaceId);
        const [created] = await insertWithinCap(tx, workspaceId, [
          {
            ...contact,
            tags: canonicalTags(contact.tags, known),
            source: i.source ?? 'manual',
            createdByUserId: userId,
          },
        ]);
        // Saved again on purpose: the mirror may treat the number as known again.
        await liftSuppressions(tx, workspaceId, [contact.phoneE164]);
        return toContactDto(await this.load(tx, workspaceId, created.id));
      }),
    );
  }

  async update(
    workspaceId: string,
    id: string,
    i: UpdateInput,
  ): Promise<ContactDto> {
    const country = toCountry(i.defaultCountry);
    return this.guarded('update', workspaceId, () =>
      this.db.transaction(async (tx) => {
        await lockContacts(tx, workspaceId);
        const existing = await this.load(tx, workspaceId, id);

        // A field left out keeps its stored value; null (or empty) clears it.
        const cleaned = cleanManualContact(
          {
            name: i.name === undefined ? existing.name : i.name,
            phone: i.phone === undefined ? existing.phoneE164 : i.phone,
            email: i.email === undefined ? existing.email : i.email,
            tags: i.tags ?? existing.tags,
          },
          country,
        );
        if (!cleaned.ok) throw validationFailed(cleaned.issues);
        const { contact } = cleaned;

        throwIfExists(
          await findMatches(
            tx,
            workspaceId,
            contact.phoneE164 ? [contact.phoneE164] : [],
            contact.email ? [contact.email] : [],
          ),
          id,
        );
        const tags =
          i.tags === undefined
            ? existing.tags
            : canonicalTags(contact.tags, await knownTags(tx, workspaceId));

        const [row] = await tx
          .update(contacts)
          .set({
            name: contact.name,
            phoneE164: contact.phoneE164,
            email: contact.email,
            tags,
            updatedAt: new Date(),
          })
          .where(
            and(eq(contacts.id, id), eq(contacts.workspaceId, workspaceId)),
          )
          .returning();
        // An old phone edited away stays away from the mirror; the new one is
        // the user's own choice, so any suppression of it is lifted.
        if (existing.phoneE164 !== contact.phoneE164) {
          await suppressPhones(tx, workspaceId, [existing.phoneE164]);
          await liftSuppressions(tx, workspaceId, [contact.phoneE164]);
        }
        return toContactDto(row);
      }),
    );
  }

  async remove(workspaceId: string, id: string): Promise<void> {
    await this.guarded('remove', workspaceId, () =>
      this.db.transaction(async (tx) => {
        await lockContacts(tx, workspaceId);
        const gone = await tx
          .delete(contacts)
          .where(
            and(eq(contacts.id, id), eq(contacts.workspaceId, workspaceId)),
          )
          .returning({ id: contacts.id, phoneE164: contacts.phoneE164 });
        if (gone.length === 0) throw contactError('CONTACT_NOT_FOUND');
        // The chat stays (D15), so the mirror must be told not to re-add it.
        await suppressPhones(
          tx,
          workspaceId,
          gone.map((g) => g.phoneE164),
        );
      }),
    );
  }

  async bulkDelete(
    workspaceId: string,
    ids: string[],
  ): Promise<{ deleted: number }> {
    if (ids.length === 0) return { deleted: 0 };
    return this.guarded('bulkDelete', workspaceId, () =>
      this.db.transaction(async (tx) => {
        await lockContacts(tx, workspaceId);
        const res = await tx.execute<{ phone_e164: string | null }>(sql`
          DELETE FROM contacts
           WHERE workspace_id = ${workspaceId}::uuid
             AND id IN (${idList(ids)})
          RETURNING phone_e164
        `);
        // The chats stay (D15), so the mirror must be told not to re-add them.
        await suppressPhones(
          tx,
          workspaceId,
          res.rows.map((r) => r.phone_e164),
        );
        return { deleted: res.rowCount ?? 0 };
      }),
    );
  }

  /**
   * Adds or removes one tag on many contacts. Add uses the casing already
   * stored in the workspace and skips a contact that has the tag (any casing)
   * or already has 20; remove matches any casing. `skipped` is every matched
   * contact of this workspace that was not changed.
   */
  async bulkTags(
    workspaceId: string,
    ids: string[],
    tag: string,
    action: 'add' | 'remove',
  ): Promise<{ updated: number; skipped: number }> {
    const [given] = cleanTags([tag]);
    if (ids.length === 0) return { updated: 0, skipped: 0 };
    return this.guarded('bulkTags', workspaceId, () =>
      this.db.transaction(async (tx) => {
        await lockContacts(tx, workspaceId);
        const matched = await this.countMatched(tx, workspaceId, ids);
        if (given === undefined) return { updated: 0, skipped: matched };

        let updated: number;
        if (action === 'add') {
          const stored =
            (await knownTags(tx, workspaceId)).get(given.toLowerCase()) ??
            given;
          const res = await tx.execute(sql`
            UPDATE contacts
               SET tags = array_append(tags, ${stored}::text), updated_at = now()
             WHERE workspace_id = ${workspaceId}::uuid
               AND id IN (${idList(ids)})
               AND NOT EXISTS (SELECT 1 FROM unnest(tags) t
                                WHERE lower(t) = lower(${stored}::text))
               AND cardinality(tags) < ${TAGS_MAX}::int
          `);
          updated = res.rowCount ?? 0;
        } else {
          const res = await tx.execute(sql`
            UPDATE contacts
               SET tags = ARRAY(SELECT u.t FROM unnest(tags) WITH ORDINALITY AS u(t, n)
                                 WHERE lower(u.t) <> lower(${given}::text)
                                 ORDER BY u.n),
                   updated_at = now()
             WHERE workspace_id = ${workspaceId}::uuid
               AND id IN (${idList(ids)})
               AND EXISTS (SELECT 1 FROM unnest(tags) t
                            WHERE lower(t) = lower(${given}::text))
          `);
          updated = res.rowCount ?? 0;
        }
        return { updated, skipped: matched - updated };
      }),
    );
  }

  /** The contact, or 404 CONTACT_NOT_FOUND when it is not in this workspace. */
  private async load(
    tx: Tx,
    workspaceId: string,
    id: string,
  ): Promise<Contact> {
    const [row] = await tx
      .select()
      .from(contacts)
      .where(and(eq(contacts.id, id), eq(contacts.workspaceId, workspaceId)))
      .limit(1);
    if (!row) throw contactError('CONTACT_NOT_FOUND');
    return row;
  }

  private async countMatched(
    tx: Tx,
    workspaceId: string,
    ids: string[],
  ): Promise<number> {
    const res = await tx.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM contacts
       WHERE workspace_id = ${workspaceId}::uuid AND id IN (${idList(ids)})
    `);
    return Number(res.rows[0]?.n ?? 0);
  }

  private guarded<T>(
    what: string,
    workspaceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return guardedDb(this.logger, `contacts.${what}`, workspaceId, fn);
  }
}
