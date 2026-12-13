import { sql } from 'drizzle-orm';
import {
  pgTable,
  uuid,
  varchar,
  text,
  bigint,
  integer,
  timestamp,
  uniqueIndex,
  index,
  check,
} from 'drizzle-orm/pg-core';
import { users } from './users.schema';
import { maestroChannelLinks } from './maestro-links.schema';

/**
 * Lifecycle of one WhatsApp agent connection (WhatsApp Agent Platform,
 * "Third-Party Agents"). See migration 0107.
 *
 *   awaiting_hello  key pasted and validated; we cannot message first, so we
 *                   wait for the creator's first inbound message
 *   active          the creator has written at least once
 *   broken          WhatsApp refused the key (rotated / revoked); key wiped
 *   disconnected    the user disconnected or replaced it; key wiped
 */
export const WHATSAPP_AGENT_STATUSES = [
  'awaiting_hello',
  'active',
  'broken',
  'disconnected',
] as const;
export type WhatsAppAgentStatus = (typeof WHATSAPP_AGENT_STATUSES)[number];

/** Statuses the poll supervisor keeps a long-poll open for. */
export const WHATSAPP_AGENT_POLLABLE_STATUSES = [
  'awaiting_hello',
  'active',
] as const satisfies readonly WhatsAppAgentStatus[];

/**
 * One row per Schedura user who connected Maestro to their own WhatsApp agent
 * (one live row per user, see `maestro_wa_agents_user_live_uniq`).
 *
 * Kept OUT of `maestro_channel_links.metadata` on purpose:
 * `BridgeLinkService.setPending()` replaces the whole metadata object, which
 * would wipe a key or an offset stored there, and a separate table keeps the
 * secret out of every `select()` on links.
 *
 * The link this row backs is `channel='whatsapp'`,
 * `external_id='wa-agent:<this id>'`.
 */
export const maestroWhatsAppAgents = pgTable(
  'maestro_whatsapp_agents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    linkId: uuid('link_id')
      .notNull()
      .references(() => maestroChannelLinks.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** AES-256-GCM (`encrypt()`), NULL once broken or disconnected. */
    apiKeyEncrypted: text('api_key_encrypted'),
    /** sha256 hex of the key, NULL once broken or disconnected. */
    keyFingerprint: varchar('key_fingerprint', { length: 64 }),
    /** `entry[0].id` from the first 200 poll. */
    agentId: varchar('agent_id', { length: 64 }),
    /** `user:<id>` from the LATEST inbound `from` (ids may change). */
    creatorParticipantId: varchar('creator_participant_id', { length: 128 }),
    creatorProfileName: text('creator_profile_name'),
    /** Last `next_offset` (signed 64-bit, never a JS number). NULL = never polled. */
    pollOffset: bigint('poll_offset', { mode: 'bigint' }),
    /** Backlog cut-off: inbound messages older than this are dropped. */
    connectedAt: timestamp('connected_at').notNull().defaultNow(),
    status: varchar('status', { length: 16 })
      .$type<WhatsAppAgentStatus>()
      .notNull()
      .default('awaiting_hello'),
    lastErrorCode: integer('last_error_code'),
    lastError: text('last_error'),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    lastPolledAt: timestamp('last_polled_at'),
    lastInboundAt: timestamp('last_inbound_at'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('maestro_wa_agents_link_uniq').on(t.linkId),
    uniqueIndex('maestro_wa_agents_fingerprint_uniq')
      .on(t.keyFingerprint)
      .where(sql`${t.keyFingerprint} IS NOT NULL`),
    uniqueIndex('maestro_wa_agents_user_live_uniq')
      .on(t.userId)
      .where(sql`${t.status} <> 'disconnected'`),
    index('maestro_wa_agents_status_idx').on(t.status),
    check(
      'maestro_wa_agents_status_check',
      sql`${t.status} IN ('awaiting_hello', 'active', 'broken', 'disconnected')`,
    ),
    // A live row holds its key; a broken or disconnected one holds none.
    check(
      'maestro_wa_agents_key_matches_status_check',
      sql`(${t.status} IN ('awaiting_hello', 'active') AND ${t.apiKeyEncrypted} IS NOT NULL AND ${t.keyFingerprint} IS NOT NULL) OR (${t.status} IN ('broken', 'disconnected') AND ${t.apiKeyEncrypted} IS NULL AND ${t.keyFingerprint} IS NULL)`,
    ),
  ],
);

export type MaestroWhatsAppAgent = typeof maestroWhatsAppAgents.$inferSelect;
export type NewMaestroWhatsAppAgent = typeof maestroWhatsAppAgents.$inferInsert;
