// Importing a file of contacts in batches, recording the opt-in the importer
// vouched for, and the preview's "already saved" lookup.
//
// Hand-rolled on purpose (no package applies): our own import ledger, merge
// rules and consent record. Phone parsing is libphonenumber-js (via
// cleanImportRow). A database error's text carries its query parameters
// (phones, emails), so it goes through guardedDb: logged by name only, a plain
// 500. No name, phone, email or file name is ever put in a log or a message.
//
// OPT-IN IS CONSENT-CRITICAL. A consent row is written only when ALL of these
// hold: the import itself carries a channel AND an attestation time (stored by
// `create`, never by `addRows`), the row says `optedIn`, and the row has a
// phone. It is written for the import's own channel only, and never replaces
// a consent that already exists (ON CONFLICT DO NOTHING).

import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { ChannelService } from '../../channels/services/channel.service';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import {
  contactImports,
  type ContactImport,
  type ContactImportFormat,
} from '../../drizzle/schema/contacts.schema';
import { validationFailed } from '../../whatsapp-templates/whatsapp-template-errors';
import { contactError, guardedDb } from './contact-errors';
import {
  applyMerges,
  countContacts,
  findMatches,
  insertWithinCap,
  knownTags,
  liftSuppressions,
  lockContacts,
  recordImportMembers,
  type Tx,
} from './contacts.queries';
import type {
  ContactMatchResponse,
  ImportBatchResult,
  ImportCreatedDto,
  ImportSummaryDto,
} from './contacts.types';
import { planBatch } from './lib/contact-merge';
import {
  canonicalTags,
  CONTACT_CAP,
  cleanImportRow,
  IMPORT_ROWS_MAX,
  sourceOfImport,
  toCountry,
  type CleanContact,
  type ImportRowInput,
} from './lib/contact-rules';

const FILE_NAME_MAX = 255;

interface OptedRow {
  phoneE164: string;
}

const summaryOf = (row: ContactImport): ImportSummaryDto => ({
  id: row.id,
  status: row.status,
  total: row.total,
  created: row.created,
  updated: row.updated,
  unchanged: row.unchanged,
  invalid: row.invalid,
});

@Injectable()
export class ContactImportsService {
  private readonly logger = new Logger(ContactImportsService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly channels: ChannelService,
  ) {}

  /**
   * Opens an import. An opt-in names one WhatsApp channel of this workspace
   * and carries the importer's attestation; the attestation time is stored
   * only together with such a channel.
   */
  async create(
    workspaceId: string,
    userId: string,
    i: {
      fileName: string;
      format: ContactImportFormat;
      isGoogle: boolean;
      optIn?: { channelId: number; attested: true };
    },
  ): Promise<ImportCreatedDto> {
    // Anything but a true attestation records no opt-in at all.
    const optIn = i.optIn?.attested === true ? i.optIn : undefined;
    if (optIn) await this.assertWhatsAppChannel(workspaceId, optIn.channelId);

    return this.guarded('create', workspaceId, async () => {
      const [row] = await this.db
        .insert(contactImports)
        .values({
          workspaceId,
          userId,
          fileName: i.fileName.slice(0, FILE_NAME_MAX),
          format: i.format,
          isGoogle: i.isGoogle,
          optInChannelId: optIn ? optIn.channelId : null,
          optInAttestedAt: optIn ? new Date() : null,
        })
        .returning({ id: contactImports.id });
      const count = await countContacts(this.db, workspaceId);
      return { id: row.id, remaining: Math.max(0, CONTACT_CAP - count) };
    });
  }

  /** One batch of rows: all of it lands, or (cap, finished import) none of it. */
  async addRows(
    workspaceId: string,
    userId: string,
    importId: string,
    i: { rows: ImportRowInput[]; defaultCountry?: string },
  ): Promise<ImportBatchResult> {
    const country = toCountry(i.defaultCountry);

    return this.guarded('addRows', workspaceId, () =>
      this.db.transaction(async (tx) => {
        const imp = await this.load(tx, workspaceId, userId, importId);
        if (imp.status !== 'open') throw contactError('IMPORT_FINISHED');
        if (imp.total + i.rows.length > IMPORT_ROWS_MAX) {
          throw validationFailed([
            {
              path: 'rows',
              rule: 'import.too_many_rows',
              message: 'That file has more than 10,000 rows.',
            },
          ]);
        }

        const invalid: ImportBatchResult['invalid'] = [];
        const valid: Array<{ contact: CleanContact; optedIn: boolean }> = [];
        i.rows.forEach((row, index) => {
          const cleaned = cleanImportRow(row, country);
          if (cleaned.ok) {
            valid.push({ contact: cleaned.contact, optedIn: cleaned.optedIn });
          } else {
            invalid.push({ index, reason: cleaned.reason });
          }
        });

        await lockContacts(tx, workspaceId);
        const known = await knownTags(tx, workspaceId);
        const rows = valid.map((v) => ({
          ...v.contact,
          tags: canonicalTags(v.contact.tags, known),
        }));
        const existing = await findMatches(
          tx,
          workspaceId,
          rows.flatMap((r) => (r.phoneE164 ? [r.phoneE164] : [])),
          rows.flatMap((r) => (r.email ? [r.email] : [])),
        );
        const plan = planBatch(rows, existing);

        // A batch over the cap throws here, before any consent is written.
        await insertWithinCap(
          tx,
          workspaceId,
          plan.inserts.map((c) => ({
            ...c,
            source: sourceOfImport(imp.format, imp.isGoogle),
            createdByUserId: userId,
          })),
        );
        await applyMerges(tx, workspaceId, plan.updates);
        // Every phone the file carries was saved (inserted or merged) on
        // purpose, so the mirror may treat it as known again.
        await liftSuppressions(
          tx,
          workspaceId,
          rows.map((r) => r.phoneE164),
        );

        await recordImportMembers(tx, workspaceId, importId, rows);

        const optInRecorded = await this.recordConsents(
          tx,
          imp,
          userId,
          valid.flatMap((v) =>
            v.optedIn && v.contact.phoneE164
              ? [{ phoneE164: v.contact.phoneE164 }]
              : [],
          ),
        );

        const count = (o: string) =>
          plan.outcomes.filter((x) => x === o).length;
        const counts = {
          created: count('created'),
          updated: count('updated'),
          unchanged: count('unchanged'),
        };
        const bumped = await tx.execute(sql`
          UPDATE contact_imports
             SET total = total + ${i.rows.length}::int,
                 created = created + ${counts.created}::int,
                 updated = updated + ${counts.updated}::int,
                 unchanged = unchanged + ${counts.unchanged}::int,
                 invalid = invalid + ${invalid.length}::int
           WHERE id = ${importId}::uuid AND status = 'open'
          RETURNING id
        `);
        // A finish slipped in after the load: undo the whole batch.
        if (bumped.rows.length === 0) throw contactError('IMPORT_FINISHED');

        return { ...counts, invalid, optInRecorded };
      }),
    );
  }

  /**
   * Closes the import. Only an open import is touched, so a repeated finish
   * changes nothing (clientInvalid is added once) and returns the same summary.
   */
  async finish(
    workspaceId: string,
    userId: string,
    importId: string,
    i: { clientInvalid?: number },
  ): Promise<ImportSummaryDto> {
    return this.guarded('finish', workspaceId, async () => {
      await this.db.execute(sql`
        UPDATE contact_imports
           SET status = 'finished', finished_at = now(),
               invalid = invalid + ${i.clientInvalid ?? 0}::int
         WHERE id = ${importId}::uuid
           AND workspace_id = ${workspaceId}::uuid
           AND user_id = ${userId}::uuid
           AND status = 'open'
      `);
      return summaryOf(await this.load(this.db, workspaceId, userId, importId));
    });
  }

  /** The saved contacts holding any of these phones or emails, in one read. */
  async match(
    workspaceId: string,
    i: { phones?: string[]; emails?: string[] },
  ): Promise<ContactMatchResponse> {
    const phones = i.phones ?? [];
    const emails = (i.emails ?? []).map((e) => e.toLowerCase());
    if (phones.length === 0 && emails.length === 0) return { matches: [] };

    return this.guarded('match', workspaceId, async () => {
      // One JSON parameter per list: drizzle would spread a JS array into a
      // comma list, which Postgres cannot read as one array.
      const res = await this.db.execute<{
        id: string;
        name: string | null;
        phone_e164: string | null;
        email: string | null;
      }>(sql`
        SELECT id, name, phone_e164, email FROM contacts
         WHERE workspace_id = ${workspaceId}::uuid
           AND (phone_e164 IN (SELECT jsonb_array_elements_text(${JSON.stringify(phones)}::jsonb))
                OR lower(email) IN (SELECT jsonb_array_elements_text(${JSON.stringify(emails)}::jsonb)))
      `);
      return {
        matches: res.rows.map((r) => ({
          contactId: r.id,
          name: r.name,
          phone: r.phone_e164,
          email: r.email,
        })),
      };
    });
  }

  /**
   * Records the opt-in for the rows that asked for it, on the import's own
   * channel. Nothing is written unless the import carries both a channel and
   * its attestation. An existing consent (a dialog one, or an earlier import's)
   * is never touched. Returns how many consents were newly recorded.
   */
  private async recordConsents(
    tx: Tx,
    imp: ContactImport,
    userId: string,
    optedIn: OptedRow[],
  ): Promise<number> {
    if (imp.optInChannelId === null || imp.optInAttestedAt === null) return 0;
    if (optedIn.length === 0) return 0;
    // The key is the E.164 without its '+', as recordConsent stores it.
    const keys = [...new Set(optedIn.map((r) => r.phoneE164.slice(1)))];
    const res = await tx.execute(sql`
      INSERT INTO whatsapp_contact_consents
        (channel_id, contact_key, consented_by_user_id, source, import_id)
      SELECT ${imp.optInChannelId}::int, k.key, ${userId}::uuid, 'import',
             ${imp.id}::uuid
        FROM jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb) AS k(key)
      ON CONFLICT (channel_id, contact_key) DO NOTHING
      RETURNING 1
    `);
    return res.rows.length;
  }

  /** The import, or 404 IMPORT_NOT_FOUND unless it is this user's in this workspace. */
  private async load(
    db: Tx | DbType,
    workspaceId: string,
    userId: string,
    importId: string,
  ): Promise<ContactImport> {
    const [row] = await db
      .select()
      .from(contactImports)
      .where(
        and(
          eq(contactImports.id, importId),
          eq(contactImports.workspaceId, workspaceId),
          eq(contactImports.userId, userId),
        ),
      )
      .limit(1);
    if (!row) throw contactError('IMPORT_NOT_FOUND');
    return row;
  }

  /** This workspace's WhatsApp channel, or 404 (the same message New message gives). */
  private async assertWhatsAppChannel(
    workspaceId: string,
    channelId: number,
  ): Promise<void> {
    const channels = await this.channels.getWorkspaceChannels(workspaceId, {
      platform: 'whatsapp',
    });
    if (!channels.some((c) => Number(c.id) === channelId)) {
      throw new NotFoundException('Channel not found in workspace');
    }
  }

  private guarded<T>(
    what: string,
    workspaceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return guardedDb(this.logger, `contacts.import.${what}`, workspaceId, fn);
  }
}
