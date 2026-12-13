import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import {
  marketingContacts,
  marketingSyncRuns,
  users,
  type MarketingContactStatus,
  type MarketingOptOutSource,
  type MarketingSyncRun,
  type MarketingSyncRunKind,
  type MarketingSyncRunStatus,
} from '../../drizzle/schema';
import { RETRY_SLOW_INTERVAL, type ContactSyncRow } from './marketing-payload';

interface RawRow {
  user_id: string;
  user_exists: boolean;
  email: string | null;
  name: string | null;
  is_email_verified: boolean | null;
  is_active: boolean | null;
  country_code: string | null;
  is_deleted: boolean;
  suppressed: boolean;
  signup_date: string | null;
  last_login_date: string | null;
  opted_out: boolean;
  plan_code: string | null;
  subscription_status: string | null;
  workspace_count: number | string;
  contact_exists: boolean;
  contact_email: string | null;
  contact_status: MarketingContactStatus | null;
  contact_hash: string | null;
  contact_attempts: number | string;
  contact_subscriber_id: string | null;
  recently_attempted: boolean;
  resubscribe_requested: boolean;
}

export interface MarketingCounts {
  eligible: number;
  synced: number;
  pending: number;
  failed: number;
  optedOut: number;
  removed: number;
}

export interface MarketingEmailsState {
  optOutAt: Date | null;
  source: MarketingOptOutSource | null;
}

/**
 * Every database read and write of the marketing sync.
 *
 * `loadRows` is THE payload query: one statement, users FULL OUTER JOIN
 * marketing_contacts, so a contact whose user row is gone (hard delete) still
 * comes back and can be removed from Sender. Dates are cut to the day in SQL
 * (`to_char` on the stored UTC timestamp) so node-postgres never parses a
 * zone-less timestamp in the process's local time.
 */
@Injectable()
export class MarketingContactsRepository {
  constructor(@Inject(DRIZZLE) private readonly db: DbType) {}

  async loadRows(userId?: string): Promise<ContactSyncRow[]> {
    const filter: SQL = userId
      ? sql`WHERE COALESCE(u.id, c.user_id) = ${userId}::uuid`
      : sql``;
    const result = await this.db.execute<Record<string, unknown>>(sql`
      SELECT
        COALESCE(u.id, c.user_id)::text AS user_id,
        (u.id IS NOT NULL) AS user_exists,
        lower(trim(u.email)) AS email,
        u.name,
        u.is_email_verified,
        u.is_active,
        u.country_code,
        (u.deleted_at IS NOT NULL) AS is_deleted,
        (u.id IS NOT NULL AND EXISTS (
          SELECT 1 FROM email_suppressions es
           WHERE es.email = lower(trim(u.email))
        )) AS suppressed,
        to_char(u.created_at, 'YYYY-MM-DD') AS signup_date,
        to_char(u.last_login_at, 'YYYY-MM-DD') AS last_login_date,
        (u.marketing_opt_out_at IS NOT NULL) AS opted_out,
        s.plan_code,
        s.status AS subscription_status,
        (SELECT count(*) FROM workspace w
          WHERE w.owner_id = u.id AND w.deleted_at IS NULL)::int AS workspace_count,
        (c.user_id IS NOT NULL) AS contact_exists,
        c.email AS contact_email,
        c.status AS contact_status,
        c.payload_hash AS contact_hash,
        COALESCE(c.attempts, 0) AS contact_attempts,
        c.sender_subscriber_id AS contact_subscriber_id,
        COALESCE(c.last_attempt_at > now() - ${RETRY_SLOW_INTERVAL}::interval, false) AS recently_attempted,
        (c.resubscribe_requested_at IS NOT NULL) AS resubscribe_requested
      FROM users u
      FULL OUTER JOIN marketing_contacts c ON c.user_id = u.id
      LEFT JOIN subscriptions s ON s.user_id = u.id
      ${filter}
      ORDER BY 1
    `);
    return (result.rows as unknown as RawRow[]).map(toRow);
  }

  /** The contact now matches what was pushed. */
  async markSynced(
    userId: string,
    input: {
      email: string;
      hash: string;
      subscriberId: string | null;
      clearResubscribe: boolean;
    },
  ): Promise<void> {
    const set: Record<string, unknown> = {
      email: input.email,
      // A new address is a new subscriber: its id replaces the old one even
      // when the reply carried none, so a deleted subscriber's id is never
      // PATCHed. Same address: keep the stored id unless a new one came back.
      senderSubscriberId: sql`CASE WHEN excluded.email IS DISTINCT FROM ${marketingContacts.email} THEN excluded.sender_subscriber_id ELSE COALESCE(excluded.sender_subscriber_id, ${marketingContacts.senderSubscriberId}) END`,
      payloadHash: input.hash,
      status: 'synced',
      lastSyncedAt: sql`now()`,
      lastAttemptAt: sql`now()`,
      lastError: null,
      attempts: 0,
      updatedAt: sql`now()`,
    };
    if (input.clearResubscribe) set.resubscribeRequestedAt = null;
    await this.db
      .insert(marketingContacts)
      .values({
        userId,
        email: input.email,
        senderSubscriberId: input.subscriberId,
        payloadHash: input.hash,
        status: 'synced',
        lastSyncedAt: sql`now()`,
        lastAttemptAt: sql`now()`,
        attempts: 0,
      })
      .onConflictDoUpdate({ target: marketingContacts.userId, set });
  }

  /**
   * The subscriber is gone from Sender, the account is not (a suppressed
   * address, or an opted-out user's old address after an email change). The
   * row stays `removed` and holds the account's CURRENT email, so an old
   * address survives nowhere.
   */
  async markRemoved(userId: string, currentEmail: string): Promise<void> {
    await this.db
      .update(marketingContacts)
      .set({
        email: currentEmail,
        status: 'removed',
        payloadHash: null,
        senderSubscriberId: null,
        lastSyncedAt: sql`now()`,
        lastAttemptAt: sql`now()`,
        lastError: null,
        attempts: 0,
        updatedAt: sql`now()`,
      })
      .where(eq(marketingContacts.userId, userId));
  }

  /**
   * The account is gone and Sender confirmed the delete: the row goes too.
   * account-deletion.service.ts: "The address must not survive next to the
   * user id anywhere". With no row left, the payload query no longer returns
   * a hard-deleted user at all, and returns an anonymised one as ineligible
   * with no contact, which decides `none`: nothing is re-created.
   */
  async deleteContact(userId: string): Promise<void> {
    await this.db
      .delete(marketingContacts)
      .where(eq(marketingContacts.userId, userId));
  }

  /**
   * Records a failed attempt. NEVER advances `payload_hash`: only a confirmed
   * success writes it, so the unsent change stays visible as a difference to
   * every later run, however many attempts fail. An existing row keeps its
   * email (after a failed email change the old subscriber may still exist and
   * must stay deletable). `attempts` counts consecutive failures.
   */
  async markFailed(
    userId: string,
    input: { email: string; error: string },
  ): Promise<void> {
    await this.db
      .insert(marketingContacts)
      .values({
        userId,
        email: input.email,
        status: 'failed',
        lastError: input.error,
        attempts: 1,
        lastAttemptAt: sql`now()`,
      })
      .onConflictDoUpdate({
        target: marketingContacts.userId,
        set: {
          status: 'failed',
          lastError: input.error,
          attempts: sql`${marketingContacts.attempts} + 1`,
          lastAttemptAt: sql`now()`,
          updatedAt: sql`now()`,
        },
      });
  }

  /**
   * The admin run's recovery after an outage: every failed contact goes back
   * to the fast (every-run) retry cadence. Returns how many were reset.
   */
  async resetFailedAttempts(): Promise<number> {
    const rows = await this.db
      .update(marketingContacts)
      .set({ attempts: 0, updatedAt: sql`now()` })
      .where(eq(marketingContacts.status, 'failed'))
      .returning({ userId: marketingContacts.userId });
    return rows.length;
  }

  /**
   * Sender says this user's (old) address is unsubscribed, bounced or
   * spam-reported: record the opt-out, source `sender`. Sets only, never
   * clears or overwrites an existing opt-out.
   */
  async optOutFromSender(userId: string): Promise<boolean> {
    const rows = await this.db
      .update(users)
      .set({
        marketingOptOutAt: sql`now()`,
        marketingOptOutSource: 'sender',
      })
      .where(and(eq(users.id, userId), isNull(users.marketingOptOutAt)))
      .returning({ id: users.id });
    return rows.length > 0;
  }

  // ---- runs ----------------------------------------------------------------

  async startRun(kind: MarketingSyncRunKind): Promise<number> {
    const [row] = await this.db
      .insert(marketingSyncRuns)
      .values({ kind, status: 'running' })
      .returning({ id: marketingSyncRuns.id });
    return row.id;
  }

  async finishRun(
    id: number,
    input: {
      status: Exclude<MarketingSyncRunStatus, 'running'>;
      pushed: number;
      failed: number;
      error: string | null;
    },
  ): Promise<void> {
    await this.db
      .update(marketingSyncRuns)
      .set({ ...input, finishedAt: sql`now()` })
      .where(eq(marketingSyncRuns.id, id));
  }

  async lastRun(kind: MarketingSyncRunKind): Promise<MarketingSyncRun | null> {
    const [row] = await this.db
      .select()
      .from(marketingSyncRuns)
      .where(eq(marketingSyncRuns.kind, kind))
      .orderBy(desc(marketingSyncRuns.startedAt), desc(marketingSyncRuns.id))
      .limit(1);
    return row ?? null;
  }

  async counts(): Promise<MarketingCounts> {
    const result = await this.db.execute<Record<string, unknown>>(sql`
      WITH u AS (
        SELECT u.id,
               (u.marketing_opt_out_at IS NOT NULL) AS opted_out,
               (u.deleted_at IS NULL
                AND lower(u.email) NOT LIKE '%@deleted.invalid'
                AND NOT EXISTS (
                  SELECT 1 FROM email_suppressions es
                   WHERE es.email = lower(trim(u.email))
                )) AS eligible
          FROM users u
      )
      SELECT
        (SELECT count(*) FROM u WHERE eligible)::int AS eligible,
        (SELECT count(*) FROM u WHERE eligible AND opted_out)::int AS opted_out,
        (SELECT count(*) FROM marketing_contacts WHERE status = 'synced')::int AS synced,
        (SELECT count(*) FROM marketing_contacts WHERE status = 'failed')::int AS failed,
        (SELECT count(*) FROM marketing_contacts WHERE status = 'removed')::int AS removed,
        ((SELECT count(*) FROM marketing_contacts WHERE status = 'pending')
          + (SELECT count(*) FROM u
               LEFT JOIN marketing_contacts c ON c.user_id = u.id
              WHERE u.eligible AND NOT u.opted_out AND c.user_id IS NULL))::int AS pending
    `);
    const r = result.rows[0] ?? {};
    const n = (k: string): number => Number(r[k] ?? 0);
    return {
      eligible: n('eligible'),
      synced: n('synced'),
      pending: n('pending'),
      failed: n('failed'),
      optedOut: n('opted_out'),
      removed: n('removed'),
    };
  }

  // ---- reverse sync ----------------------------------------------------------

  /**
   * Opts out the users whose pushed email Sender reports as unsubscribed,
   * bounced or spam-reported. SETS only, never clears: the WHERE requires
   * `marketing_opt_out_at IS NULL`, so an existing opt-out (any source) is
   * left exactly as it is. Skips a contact with a pending re-opt-in, and one
   * synced after `before` (the run's start): its Sender status in the page
   * just read may predate our own ACTIVE.
   */
  async markOptedOutBySender(
    emails: string[],
    before: Date,
  ): Promise<{ userId: string; email: string }[]> {
    if (emails.length === 0) return [];
    const result = await this.db.execute<Record<string, unknown>>(sql`
      UPDATE users u
         SET marketing_opt_out_at = now(),
             marketing_opt_out_source = 'sender'
        FROM marketing_contacts c
       WHERE c.user_id = u.id
         AND c.email IN (SELECT jsonb_array_elements_text(${JSON.stringify(emails)}::jsonb))
         AND u.marketing_opt_out_at IS NULL
         AND c.status <> 'removed'
         AND c.resubscribe_requested_at IS NULL
         AND (c.last_synced_at IS NULL OR c.last_synced_at < ${before.toISOString()}::timestamptz)
      RETURNING u.id::text AS user_id, c.email AS email
    `);
    return (result.rows as unknown as { user_id: string; email: string }[]).map(
      (r) => ({ userId: r.user_id, email: r.email }),
    );
  }

  // ---- the user's own setting ----------------------------------------------------

  async getMarketingEmails(
    userId: string,
  ): Promise<MarketingEmailsState | null> {
    const [row] = await this.db
      .select({
        optOutAt: users.marketingOptOutAt,
        source: users.marketingOptOutSource,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return row ?? null;
  }

  /** Off. A no-op when already off (the first opt-out keeps its record). */
  async optOut(userId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const changed = await tx
        .update(users)
        .set({
          marketingOptOutAt: sql`now()`,
          marketingOptOutSource: 'user',
        })
        .where(and(eq(users.id, userId), isNull(users.marketingOptOutAt)))
        .returning({ id: users.id });
      // Cancels a re-opt-in that has not reached Sender yet.
      await tx
        .update(marketingContacts)
        .set({ resubscribeRequestedAt: null, updatedAt: sql`now()` })
        .where(
          and(
            eq(marketingContacts.userId, userId),
            isNotNull(marketingContacts.resubscribeRequestedAt),
          ),
        );
      return changed.length > 0;
    });
  }

  /**
   * On: the user's explicit re-opt-in, the ONLY writer of
   * `resubscribe_requested_at`. A no-op when already on.
   */
  async optIn(userId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const changed = await tx
        .update(users)
        .set({ marketingOptOutAt: null, marketingOptOutSource: null })
        .where(and(eq(users.id, userId), isNotNull(users.marketingOptOutAt)))
        .returning({ email: users.email });
      if (changed.length === 0) return false;
      await tx
        .insert(marketingContacts)
        .values({
          userId,
          email: changed[0].email.trim().toLowerCase(),
          status: 'pending',
          resubscribeRequestedAt: sql`now()`,
        })
        .onConflictDoUpdate({
          target: marketingContacts.userId,
          set: { resubscribeRequestedAt: sql`now()`, updatedAt: sql`now()` },
        });
      return true;
    });
  }
}

function toRow(r: RawRow): ContactSyncRow {
  return {
    userId: r.user_id,
    userExists: r.user_exists,
    email: r.email,
    name: r.name,
    isEmailVerified: r.is_email_verified,
    isActive: r.is_active,
    countryCode: r.country_code,
    isDeleted: r.is_deleted,
    suppressed: r.suppressed,
    signupDate: r.signup_date,
    lastLoginDate: r.last_login_date,
    optedOut: r.opted_out,
    planCode: r.plan_code,
    subscriptionStatus: r.subscription_status,
    workspaceCount: Number(r.workspace_count) || 0,
    contactExists: r.contact_exists,
    contactEmail: r.contact_email,
    contactStatus: r.contact_status,
    contactHash: r.contact_hash,
    contactAttempts: Number(r.contact_attempts) || 0,
    contactSubscriberId: r.contact_subscriber_id,
    recentlyAttempted: r.recently_attempted,
    resubscribeRequested: r.resubscribe_requested,
  };
}
