// Reading a workspace's contacts: the list, the tag counts, one contact and the
// CSV export.
//
// Hand-rolled on purpose (no package applies): our own keyset list and opt-in
// summary over our own tables. Phone and CSV handling stay in libphonenumber-js
// and lib/contacts-csv. A database error's text carries its query parameters
// (a search term, a phone), so it goes through guardedDb: logged by name only,
// a plain 500. No name, phone, search term or chat text is ever logged.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { parsePhoneNumberFromString } from 'libphonenumber-js/min';
import { ChannelService } from '../../channels/services/channel.service';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import { contacts } from '../../drizzle/schema/contacts.schema';
import { contactError, guardedDb } from './contact-errors';
import {
  consentsOf,
  countListed,
  exportContacts,
  latestChat,
  listContacts,
  tagCounts,
  type ContactFilter,
} from './contacts.queries';
import type {
  ContactDetailDto,
  ContactListResponse,
  ContactTagsResponse,
} from './contacts.types';
import { toContactDto } from './contacts.service';
import { toCsv } from './lib/contacts-csv';
import {
  decodeContactsCursor,
  encodeContactsCursor,
} from './lib/contacts-cursor';
import { KnownPeopleSyncService } from './known-people-sync.service';

export const LIST_LIMIT_DEFAULT = 50;
export const LIST_LIMIT_MAX = 100;
const CSV_HEADER = ['Name', 'Phone', 'Email', 'Tags', 'Source', 'Created at'];

/** Postgres rejects a NUL in a text parameter; none can be stored, so none can match. */
const withoutNul = (s: string): string => s.split('\u0000').join('');

interface ListQuery {
  q?: string;
  tag?: string[];
  cursor?: string;
  limit?: number;
}

@Injectable()
export class ContactsReadService {
  private readonly logger = new Logger(ContactsReadService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly channels: ChannelService,
    private readonly knownPeople: KnownPeopleSyncService,
  ) {}

  async list(workspaceId: string, q: ListQuery): Promise<ContactListResponse> {
    const cursor = q.cursor ? decodeContactsCursor(q.cursor) : undefined;
    const limit = Math.min(
      Math.max(1, Math.floor(q.limit ?? LIST_LIMIT_DEFAULT)),
      LIST_LIMIT_MAX,
    );
    const filter = this.filterOf(q);

    return this.guarded('list', workspaceId, async () => {
      await this.knownPeople.syncIfDue(workspaceId);
      const wa = await this.whatsAppChannels(workspaceId);
      const [rows, total] = await Promise.all([
        listContacts(this.db, workspaceId, {
          ...filter,
          cursor,
          limit,
          waChannelIds: wa.ids,
        }),
        cursor ? null : countListed(this.db, workspaceId, filter),
      ]);

      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        items: page.map((r) => ({
          ...toContactDto(r.contact),
          optIn: { agreed: r.agreed, total: wa.ids.length },
        })),
        nextCursor:
          rows.length > limit && last
            ? encodeContactsCursor({ key: last.sortKey, id: last.contact.id })
            : null,
        total,
        defaultCountry: wa.defaultCountry,
      };
    });
  }

  async tags(workspaceId: string): Promise<ContactTagsResponse> {
    return this.guarded('tags', workspaceId, async () => ({
      items: await tagCounts(this.db, workspaceId),
    }));
  }

  async get(workspaceId: string, id: string): Promise<ContactDetailDto> {
    return this.guarded('get', workspaceId, async () => {
      const [row] = await this.db
        .select()
        .from(contacts)
        .where(and(eq(contacts.id, id), eq(contacts.workspaceId, workspaceId)))
        .limit(1);
      if (!row) throw contactError('CONTACT_NOT_FOUND');

      const digits = row.phoneE164?.slice(1) ?? null;
      if (digits === null)
        return { ...toContactDto(row), optIn: [], chat: null };

      const wa = await this.whatsAppChannels(workspaceId);
      const [consents, chat] = await Promise.all([
        consentsOf(this.db, wa.ids, digits),
        latestChat(this.db, workspaceId, digits),
      ]);
      const byChannel = new Map(consents.map((c) => [c.channelId, c]));
      return {
        ...toContactDto(row),
        optIn: wa.ids.map((channelId) => {
          const c = byChannel.get(channelId);
          return {
            channelId,
            consentedAt: c ? c.consentedAt.toISOString() : null,
            source: c ? c.source : null,
          };
        }),
        chat: chat
          ? {
              conversationId: chat.conversationId,
              lastMessageText: chat.lastMessageText,
              lastMessageAt: chat.lastMessageAt.toISOString(),
            }
          : null,
      };
    });
  }

  async exportCsv(
    workspaceId: string,
    q: Pick<ListQuery, 'q' | 'tag'>,
  ): Promise<{ fileName: string; body: string }> {
    const rows = await this.guarded('export', workspaceId, () =>
      exportContacts(this.db, workspaceId, this.filterOf(q)),
    );
    return {
      fileName: `contacts-${new Date().toISOString().slice(0, 10)}.csv`,
      body: toCsv(
        CSV_HEADER,
        rows.map((r) => [
          r.name,
          r.phoneE164,
          r.email,
          r.tags.join(', '),
          r.source,
          r.createdAt.toISOString(),
        ]),
      ),
    };
  }

  private filterOf(q: Pick<ListQuery, 'q' | 'tag'>): ContactFilter {
    return {
      q: q.q === undefined ? undefined : withoutNul(q.q),
      tags: q.tag?.map(withoutNul),
    };
  }

  /**
   * The workspace's WhatsApp channel ids (lowest first) and the country of the
   * lowest one's own number, which is what a typed national number is read in.
   */
  private async whatsAppChannels(
    workspaceId: string,
  ): Promise<{ ids: number[]; defaultCountry: string | null }> {
    const channels = (
      await this.channels.getWorkspaceChannels(workspaceId, {
        platform: 'whatsapp',
      })
    )
      .map((c) => ({ id: Number(c.id), metadata: c.metadata }))
      .sort((a, b) => a.id - b.id);
    const own = String(channels[0]?.metadata?.displayPhoneNumber ?? '').replace(
      /\D/g,
      '',
    );
    return {
      ids: channels.map((c) => c.id),
      defaultCountry:
        own === ''
          ? null
          : (parsePhoneNumberFromString(`+${own}`)?.country ?? null),
    };
  }

  private guarded<T>(
    what: string,
    workspaceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return guardedDb(this.logger, `contacts.${what}`, workspaceId, fn);
  }
}
