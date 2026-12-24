// Delivery receipts of the WhatsApp messages WE sent (BE-3, spec 5.10).
//
// Meta's webhooks arrive late, twice, and out of order. The stored state only
// ever moves forward: `applyDelivery` is ONE conditional UPDATE whose WHERE
// clause names the states the row may leave. No read-then-write, so two
// webhooks racing on one row cannot undo each other either.
//
// Hand-rolled on purpose (no package applies): this is our own state machine
// over our own `inbox_items.metadata.delivery`.

import { and, desc, eq, sql } from 'drizzle-orm';
import { liveWorkspaces } from '../../posts/soft-delete/soft-delete';
import type { DbType } from '../../drizzle/db';
import { inboxItems } from '../../drizzle/schema/inbox.schema';
import { inboxConversations } from '../../drizzle/schema/inbox-conversations.schema';
import { whatsappMessageTemplates } from '../../drizzle/schema/whatsapp-templates.schema';
import { workspace } from '../../drizzle/schema/workspace.schema';
import type { DeliveryInfo } from '../conversations/dto/contract';

type DeliveryState = DeliveryInfo['state'];

/**
 * The states a row may be in for a new `state` to be written over it
 * (`null` = no delivery stored yet). Same state again is allowed, but only
 * for a receipt at least as new as the stored one (see `applyDelivery`), so a
 * replayed older receipt cannot move `at` backwards; `failed` never overwrites
 * `read`, and nothing overwrites `failed`.
 */
export const DELIVERY_ALLOWED_FROM: Record<
  DeliveryState,
  (DeliveryState | null)[]
> = {
  sent: [null, 'sent'],
  delivered: [null, 'sent', 'delivered'],
  read: [null, 'sent', 'delivered', 'read'],
  failed: [null, 'sent', 'delivered'],
};

export interface ChangedDeliveryRow {
  id: string;
  workspaceId: string;
  threadKey: string;
}

/**
 * Writes `metadata.delivery` of our own outbound message `messageId` (a wamid)
 * on `channelId`, when its stored state allows it. Other metadata keys
 * (`template`, `attachments`, ...) are untouched. Returns the row that
 * changed, or null when nothing did: an unknown wamid, an inbound message
 * with the same id, or a receipt that would move the state backwards.
 */
export async function applyDelivery(
  dbx: DbType,
  i: { channelId: number; messageId: string; delivery: DeliveryInfo },
): Promise<ChangedDeliveryRow | null> {
  // '' stands for "no delivery stored" (a NULL or missing metadata too).
  const allowed = DELIVERY_ALLOWED_FROM[i.delivery.state].map((s) => s ?? '');
  const rows = await dbx
    .update(inboxItems)
    .set({
      metadata: sql`jsonb_set(coalesce(${inboxItems.metadata}, '{}'::jsonb), '{delivery}', ${JSON.stringify(i.delivery)}::jsonb)`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(inboxItems.channelId, i.channelId),
        eq(inboxItems.platformItemId, i.messageId),
        eq(inboxItems.fromMe, true),
        sql`coalesce(${inboxItems.metadata}->'delivery'->>'state', '') in (${sql.join(
          allowed.map((s) => sql`${s}`),
          sql`, `,
        )})`,
        // The same state again (a replayed receipt) may only move `at`
        // forward: an older replay of `delivered` must not rewrite it. Part of
        // the same single UPDATE, so it stays atomic.
        sql`(coalesce(${inboxItems.metadata}->'delivery'->>'state', '') <> ${i.delivery.state}
          or ${inboxItems.metadata}->'delivery'->>'at' is null
          or (${inboxItems.metadata}->'delivery'->>'at')::timestamptz <= ${i.delivery.at}::timestamptz)`,
      ),
    )
    .returning({
      id: inboxItems.id,
      workspaceId: inboxItems.workspaceId,
      threadKey: inboxItems.threadKey,
    });
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    threadKey: row.threadKey ?? '',
  };
}

/** The inbox conversation of a thread; null when it has none (yet). */
export async function conversationIdOf(
  dbx: DbType,
  i: { workspaceId: string; threadKey: string },
): Promise<string | null> {
  const [row] = await dbx
    .select({ id: inboxConversations.id })
    .from(inboxConversations)
    .where(
      and(
        eq(inboxConversations.workspaceId, i.workspaceId),
        eq(inboxConversations.threadKey, i.threadKey),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/** What a `failed` receipt needs to say why, read from the message it is about. */
export interface FailureContext {
  workspaceId: string;
  conversationId: string | null;
  /** `metadata.template` as stored at send time, when there is one. */
  template: {
    templateId: string | null;
    name: string;
    category: string;
  } | null;
}

export async function readFailureContext(
  dbx: DbType,
  i: { channelId: number; messageId: string },
): Promise<FailureContext | null> {
  const [row] = await dbx
    .select({
      workspaceId: inboxItems.workspaceId,
      conversationId: inboxItems.conversationId,
      metadata: inboxItems.metadata,
    })
    .from(inboxItems)
    .where(
      and(
        eq(inboxItems.channelId, i.channelId),
        eq(inboxItems.platformItemId, i.messageId),
        eq(inboxItems.fromMe, true),
      ),
    )
    .limit(1);
  if (!row) return null;
  const raw = (row.metadata as Record<string, unknown> | null)?.template;
  const t =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  const template =
    t && typeof t.name === 'string' && typeof t.category === 'string'
      ? {
          templateId: typeof t.templateId === 'string' ? t.templateId : null,
          name: t.name,
          category: t.category,
        }
      : null;
  return {
    workspaceId: row.workspaceId,
    conversationId: row.conversationId,
    template,
  };
}

/** First word of the contact's name (their latest inbound message), else their handle; null when unknown. */
export async function contactFirstName(
  dbx: DbType,
  i: { workspaceId: string; channelId: number; conversationId: string },
): Promise<string | null> {
  const [latest] = await dbx
    .select({
      displayName: inboxItems.authorDisplayName,
      handle: inboxItems.authorHandle,
    })
    .from(inboxItems)
    .where(
      and(
        eq(inboxItems.workspaceId, i.workspaceId),
        eq(inboxItems.channelId, i.channelId),
        eq(inboxItems.conversationId, i.conversationId),
        eq(inboxItems.fromMe, false),
      ),
    )
    .orderBy(desc(inboxItems.platformCreatedAt))
    .limit(1);
  const first = latest?.displayName?.trim().split(/\s+/)[0];
  return first || latest?.handle?.trim() || null;
}

/** When Meta's pause on a template ends, or null. */
export async function templatePausedUntil(
  dbx: DbType,
  i: { workspaceId: string; templateId: string },
): Promise<Date | null> {
  const [row] = await dbx
    .select({ pausedUntil: whatsappMessageTemplates.pausedUntil })
    .from(whatsappMessageTemplates)
    .where(
      and(
        eq(whatsappMessageTemplates.id, i.templateId),
        eq(whatsappMessageTemplates.workspaceId, i.workspaceId),
      ),
    )
    .limit(1);
  return row?.pausedUntil ?? null;
}

export async function workspaceZone(
  dbx: DbType,
  workspaceId: string,
): Promise<string> {
  const [row] = await dbx
    .select({ timezone: workspace.timezone })
    .from(workspace)
    .where(and(eq(workspace.id, workspaceId), liveWorkspaces()))
    .limit(1);
  return row?.timezone ?? 'UTC';
}
