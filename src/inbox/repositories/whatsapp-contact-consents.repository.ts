// Who confirmed that a contact agreed to WhatsApp messages (migration 0114).
//
// Hand-rolled on purpose (no package applies): this is our own table over our
// own channel.
//
// Plain functions over a db handle, because `InboxService` uses the global
// `db` with no DI; `WhatsAppContactConsentsRepository` wraps them for the
// classes that inject the db.

import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import { whatsappContactConsents } from '../../drizzle/schema/whatsapp-contact-consents.schema';

export interface ContactConsent {
  at: Date;
  byUserId: string | null;
}

/** The stored consent for a contact on a channel, or null when none. */
export async function findConsent(
  db: DbType,
  channelId: number,
  contactKey: string,
): Promise<ContactConsent | null> {
  const [row] = await db
    .select({
      at: whatsappContactConsents.consentedAt,
      byUserId: whatsappContactConsents.consentedByUserId,
    })
    .from(whatsappContactConsents)
    .where(
      and(
        eq(whatsappContactConsents.channelId, channelId),
        eq(whatsappContactConsents.contactKey, contactKey),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Records that `userId` confirmed the contact agreed. The FIRST consent's who
 * and when are kept: the insert does nothing on a conflict, and the stored row
 * is read back and returned either way.
 */
export async function recordConsent(
  db: DbType,
  i: { channelId: number; contactKey: string; userId: string },
): Promise<ContactConsent> {
  await db
    .insert(whatsappContactConsents)
    .values({
      channelId: i.channelId,
      contactKey: i.contactKey,
      consentedByUserId: i.userId,
    })
    .onConflictDoNothing({
      target: [
        whatsappContactConsents.channelId,
        whatsappContactConsents.contactKey,
      ],
    });
  const stored = await findConsent(db, i.channelId, i.contactKey);
  // The row exists: we just inserted it, or it was already there. Only a
  // concurrent channel delete between the two statements leaves none.
  if (!stored) throw new Error('WhatsApp consent was not stored');
  return stored;
}

@Injectable()
export class WhatsAppContactConsentsRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DbType) {}

  find(channelId: number, contactKey: string): Promise<ContactConsent | null> {
    return findConsent(this.db, channelId, contactKey);
  }

  record(i: {
    channelId: number;
    contactKey: string;
    userId: string;
  }): Promise<ContactConsent> {
    return recordConsent(this.db, i);
  }
}
