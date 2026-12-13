import {
  bigserial,
  check,
  char,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const MARKETING_CONTACT_STATUSES = [
  'pending',
  'synced',
  'failed',
  'removed',
] as const;
export type MarketingContactStatus =
  (typeof MARKETING_CONTACT_STATUSES)[number];

export const MARKETING_OPT_OUT_SOURCES = ['user', 'sender', 'admin'] as const;
export type MarketingOptOutSource = (typeof MARKETING_OPT_OUT_SOURCES)[number];

export const MARKETING_SYNC_RUN_KINDS = ['push', 'reverse'] as const;
export type MarketingSyncRunKind = (typeof MARKETING_SYNC_RUN_KINDS)[number];

export const MARKETING_SYNC_RUN_STATUSES = [
  'running',
  'ok',
  'partial',
  'failed',
] as const;
export type MarketingSyncRunStatus =
  (typeof MARKETING_SYNC_RUN_STATUSES)[number];

/**
 * What our side last pushed to Sender.net for one user (migration 0106).
 *
 * `user_id` is deliberately NOT a foreign key: the row must outlive a hard
 * delete of the user so the subscriber can still be removed from Sender.
 * `email` is the address as pushed. Account deletion anonymises
 * `users.email`, so this stored copy is what deletes the right subscriber.
 */
export const marketingContacts = pgTable(
  'marketing_contacts',
  {
    userId: uuid('user_id').primaryKey(),
    email: varchar('email', { length: 255 }).notNull(),
    senderSubscriberId: varchar('sender_subscriber_id', { length: 64 }),
    /** sha256 of the last payload attempted (see marketing-payload.ts). */
    payloadHash: char('payload_hash', { length: 64 }),
    status: varchar('status', { length: 16 })
      .$type<MarketingContactStatus>()
      .notNull()
      .default('pending'),
    /**
     * Set ONLY by the user's own re-opt-in; the processor sends PATCH
     * `subscriber_status: ACTIVE` while it is set, then clears it. Durable so
     * a lost job cannot strand the request, and the reverse sync skips the
     * row while it is set (Sender still says unsubscribed until then).
     */
    resubscribeRequestedAt: timestamp('resubscribe_requested_at', {
      withTimezone: true,
    }),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }),
    /**
     * The last attempt, failed or not. The push cron's slow retry cadence
     * reads it once `attempts` passes the threshold. Its own column on
     * purpose: updated_at moves for other reasons (the user's toggle).
     */
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    lastError: text('last_error'),
    attempts: integer('attempts').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('marketing_contacts_email_idx').on(t.email),
    check(
      'marketing_contacts_status_check',
      sql`${t.status} IN ('pending', 'synced', 'failed', 'removed')`,
    ),
  ],
);

/** One row per push or reverse run, for the admin status card. */
export const marketingSyncRuns = pgTable(
  'marketing_sync_runs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    kind: varchar('kind', { length: 16 })
      .$type<MarketingSyncRunKind>()
      .notNull(),
    startedAt: timestamp('started_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    status: varchar('status', { length: 16 })
      .$type<MarketingSyncRunStatus>()
      .notNull()
      .default('running'),
    pushed: integer('pushed').notNull().default(0),
    failed: integer('failed').notNull().default(0),
    error: text('error'),
  },
  (t) => [
    index('marketing_sync_runs_kind_started_idx').on(
      t.kind,
      t.startedAt.desc(),
    ),
    check(
      'marketing_sync_runs_kind_check',
      sql`${t.kind} IN ('push', 'reverse')`,
    ),
    check(
      'marketing_sync_runs_status_check',
      sql`${t.status} IN ('running', 'ok', 'partial', 'failed')`,
    ),
  ],
);

export type MarketingContact = typeof marketingContacts.$inferSelect;
export type MarketingSyncRun = typeof marketingSyncRuns.$inferSelect;
