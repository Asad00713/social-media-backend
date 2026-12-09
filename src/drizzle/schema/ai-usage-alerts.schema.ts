import {
  bigserial,
  check,
  index,
  pgTable,
  smallint,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { workspace } from './workspace.schema';

export const AI_USAGE_ALERT_SCOPES = ['day', 'month'] as const;
export type AiUsageAlertScope = (typeof AI_USAGE_ALERT_SCOPES)[number];

export const AI_USAGE_ALERT_THRESHOLDS = [80, 100] as const;
export type AiUsageAlertThreshold = (typeof AI_USAGE_ALERT_THRESHOLDS)[number];

/**
 * One row per AI-credit threshold alert a workspace's owner was sent
 * (migration 0103) — the `billing_payment_alerts` shape.
 *
 * `alert_key` is unique (`<workspaceId>:<scope>:<period>:<threshold>`). The
 * sender CLAIMS it with `INSERT … ON CONFLICT DO NOTHING RETURNING` and only
 * the winner notifies. That matters more here than for payments: once past
 * 80%, EVERY later charge in the period re-evaluates the threshold, and two
 * concurrent turns cross it together.
 *
 * Kept apart from `notifications`, whose rows the user can delete — deleting
 * the bell must not re-arm the alert.
 */
export const aiUsageAlerts = pgTable(
  'ai_usage_alerts',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspace.id, { onDelete: 'cascade' }),
    alertKey: varchar('alert_key', { length: 255 }).notNull().unique(),
    /** `day` | `month` (CHECK in the migration). */
    scope: varchar('scope', { length: 8 }).$type<AiUsageAlertScope>().notNull(),
    /** 80 | 100 (CHECK in the migration). */
    threshold: smallint('threshold').$type<AiUsageAlertThreshold>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index('ai_usage_alerts_workspace_created_idx').on(
      t.workspaceId,
      t.createdAt.desc(),
    ),
    check('ai_usage_alerts_scope_check', sql`${t.scope} IN ('day', 'month')`),
    check('ai_usage_alerts_threshold_check', sql`${t.threshold} IN (80, 100)`),
  ],
);

export type AiUsageAlert = typeof aiUsageAlerts.$inferSelect;
