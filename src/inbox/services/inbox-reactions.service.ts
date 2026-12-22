// Reactions on DM messages, from every platform that has them (Phase D,
// BE-2). Stored on the message row as `metadata.reactions`: one emoji per
// actor, `'me'` for the business, the platform user id for anyone else.
//
// Hand-rolled on purpose (no package applies): this is our own jsonb shape on
// our own `inbox_items` rows. The emoji parsing is a few code-point rules for
// what WhatsApp, Telegram, Meta and Discord actually send, not general emoji
// handling.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import type { DbType } from '../../drizzle/db';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import { inboxItems } from '../../drizzle/schema/inbox.schema';
import { InboxRealtimeService } from '../conversations/services/inbox-realtime.service';
import { conversationIdOf } from '../repositories/delivery-status.repository';
import { isReactionEmoji } from '../conversations/lib/reaction-emoji';

/** The actor key of the business's own reaction. */
export const OUR_REACTION_KEY = 'me';

/** WhatsApp's text form: "U+1F44D", or several code points "U+2764 U+FE0F". */
const CODE_POINT_TEXT = /^U\+[0-9A-F]{1,6}(?:[\s,]*U\+[0-9A-F]{1,6})*$/i;
const CODE_POINT = /U\+([0-9A-F]{1,6})/gi;

/**
 * A reaction emoji as we store it.
 *
 * - `null` / `undefined` / blank text → `null`: the reaction is removed.
 * - `"U+1F44D"` or `"U+2764 U+FE0F"` (WhatsApp) → the character(s).
 * - one emoji (`isReactionEmoji`, the rule the request DTO uses too) → itself.
 * - anything else (words, numbers, a custom emoji, two emoji, an invalid
 *   code point, something too long) → `undefined`: unreadable, change
 *   nothing. Junk must never remove a reaction.
 */
export function normalizeReactionEmoji(
  raw: unknown,
): string | null | undefined {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') return undefined;
  const text = raw.trim();
  if (text === '') return null;

  let emoji = text;
  if (CODE_POINT_TEXT.test(text)) {
    const points = [...text.matchAll(CODE_POINT)].map((m) =>
      parseInt(m[1], 16),
    );
    const valid = points.every(
      (p) => p <= 0x10ffff && (p < 0xd800 || p > 0xdfff),
    );
    if (!valid) return undefined;
    emoji = String.fromCodePoint(...points);
  }
  return isReactionEmoji(emoji) ? emoji : undefined;
}

export interface ApplyReactionInput {
  channelId: number;
  /** The platform id of the message reacted to; one of its aliases matches too. */
  targetPlatformItemId: string;
  /** `'me'` for the business, else the reacting user's platform id. */
  actorKey: string;
  /** The emoji (any form `normalizeReactionEmoji` reads); null removes. */
  emoji: string | null;
  /**
   * The platform conversation the message is in. Needed where message ids
   * are only unique per chat (Telegram); omitted where they are global.
   */
  conversationId?: string;
  /**
   * A removal clears the actor's reaction only while it is still this emoji.
   * For platforms where one person holds several reactions (Discord): taking
   * away an older one must not clear the newer one we show.
   */
  onlyIfCurrent?: string;
}

interface ChangedRow {
  id: string;
  workspaceId: string;
  threadKey: string | null;
}

/** The DM rows of a channel that a platform message id names (id or alias). */
function messageScope(
  channelId: number,
  platformItemId: string,
  conversationId: string | undefined,
): SQL {
  return and(
    eq(inboxItems.channelId, channelId),
    eq(inboxItems.type, 'dm'),
    or(
      eq(inboxItems.platformItemId, platformItemId),
      // One logical send can hold several platform ids (Telegram album,
      // split long text): a reaction on any of them lands on the row.
      sql`${inboxItems.metadata}->'platformAliases' @> jsonb_build_array(${platformItemId}::text)`,
    ),
    conversationId === undefined
      ? undefined
      : eq(inboxItems.conversationId, conversationId),
  )!;
}

export interface ReactionTarget {
  channelId: number;
  platformItemId: string;
  conversationId?: string;
}

/**
 * The ids of the DM rows a reaction target names (exported for the SQL
 * spec). `by: 'id'` is the exact `(channel_id, platform_item_id)` key, which
 * the unique index answers; `by: 'alias'` looks in `metadata.platformAliases`
 * (one send split into several platform messages: a Telegram album, a long
 * text) and scans the channel's DMs, so it runs only when the id missed.
 */
export function reactionTargetQuery(
  dbx: DbType,
  t: ReactionTarget,
  by: 'id' | 'alias',
) {
  return dbx
    .select({ id: inboxItems.id })
    .from(inboxItems)
    .where(
      and(
        eq(inboxItems.channelId, t.channelId),
        eq(inboxItems.type, 'dm'),
        by === 'id'
          ? eq(inboxItems.platformItemId, t.platformItemId)
          : sql`${inboxItems.metadata}->'platformAliases' @> jsonb_build_array(${t.platformItemId}::text)`,
        t.conversationId === undefined
          ? undefined
          : eq(inboxItems.conversationId, t.conversationId),
      ),
    );
}

/** The rows a reaction lands on: the exact id first, an alias only on a miss. */
async function resolveReactionTarget(
  dbx: DbType,
  t: ReactionTarget,
): Promise<string[]> {
  const exact = await reactionTargetQuery(dbx, t, 'id');
  if (exact.length > 0) return exact.map((r) => r.id);
  const aliased = await reactionTargetQuery(dbx, t, 'alias');
  return aliased.map((r) => r.id);
}

export interface ReactionUpdateInput {
  /** The rows, as `resolveReactionTarget` found them. */
  rowIds: string[];
  actorKey: string;
  /** Already normalised; null removes. */
  emoji: string | null;
  /** Already normalised: a removal only while the stored emoji is this. */
  onlyIfCurrent?: string;
}

/**
 * The ONE UPDATE that writes a reaction (exported for the SQL spec). Atomic:
 * the new map is computed from the stored one inside the statement, so two
 * reactions racing on one message never overwrite each other. A deleted
 * message is never touched, and the WHERE clause also requires a real change,
 * so RETURNING lists only the rows that changed.
 */
export function reactionUpdate(dbx: DbType, i: ReactionUpdateInput) {
  const base = sql`coalesce(${inboxItems.metadata}, '{}'::jsonb)`;
  const stored = sql`(CASE WHEN jsonb_typeof(${inboxItems.metadata}->'reactions') = 'object' THEN ${inboxItems.metadata}->'reactions' ELSE '{}'::jsonb END)`;
  const current = sql`(${inboxItems.metadata}->'reactions'->>${i.actorKey}::text)`;

  const metadata =
    i.emoji === null
      ? // The last reaction gone: drop the key, so "no reactions" has one shape.
        sql`CASE WHEN (${stored} - ${i.actorKey}::text) = '{}'::jsonb
              THEN ${base} - 'reactions'
              ELSE jsonb_set(${base}, '{reactions}', ${stored} - ${i.actorKey}::text) END`
      : sql`jsonb_set(${base}, '{reactions}', ${stored} || jsonb_build_object(${i.actorKey}::text, ${i.emoji}::text))`;

  const changes =
    i.emoji !== null
      ? sql`${current} IS DISTINCT FROM ${i.emoji}::text`
      : i.onlyIfCurrent !== undefined
        ? sql`${current} = ${i.onlyIfCurrent}::text`
        : sql`${current} IS NOT NULL`;

  return dbx
    .update(inboxItems)
    .set({ metadata, updatedAt: sql`now()` })
    .where(
      and(
        inArray(inboxItems.id, i.rowIds),
        // A late reaction must not touch a deleted message.
        sql`(${inboxItems.metadata}->>'deletedAt') IS NULL`,
        changes,
      ),
    )
    .returning({
      id: inboxItems.id,
      workspaceId: inboxItems.workspaceId,
      threadKey: inboxItems.threadKey,
    });
}

export interface ConversationReactionInput {
  workspaceId: string;
  threadKey: string;
  /** The changed rows of this thread (one, unless aliases matched several). */
  itemIds: string[];
  actorKey: string;
  /** Already normalised; null removes. */
  emoji: string | null;
}

/**
 * The ONE UPDATE that records a reaction on the conversation row, for the
 * list (0118; exported for the SQL spec). `last_activity_at` is a generated
 * column, so it follows by itself; the unread count is never touched (a
 * reaction never makes a chat unread). RETURNING lists the row only when it
 * changed: a removal changes it only while the stored reaction is that
 * actor's, on that message.
 *
 * The reactor's name: ours is none (the client says "You"); anyone else's is
 * the name on their latest message in the thread, else null (a 1:1 DM then
 * shows the row's title). `last_reaction_at` is cut to milliseconds, like
 * the sync's `last_message_at`, so the two compare cleanly everywhere.
 */
export function conversationReactionWrite(i: ConversationReactionInput): SQL {
  const scope = sql`c.workspace_id = ${i.workspaceId}::uuid AND c.thread_key = ${i.threadKey}`;
  if (i.emoji === null) {
    const ids = sql.join(
      i.itemIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    return sql`
      UPDATE inbox_conversations c
         SET last_reaction_at = NULL,
             last_reaction_emoji = NULL,
             last_reaction_from_me = NULL,
             last_reaction_actor_label = NULL,
             last_reaction_item_id = NULL,
             last_reaction_actor_key = NULL,
             updated_at = now()
       WHERE ${scope}
         AND c.last_reaction_item_id IN (${ids})
         AND c.last_reaction_actor_key = ${i.actorKey}::text
      RETURNING c.id
    `;
  }
  const isOurs = i.actorKey === OUR_REACTION_KEY;
  const label = isOurs
    ? sql`NULL`
    : sql`(SELECT COALESCE(NULLIF(btrim(i.author_display_name), ''),
                           NULLIF(btrim(i.author_handle), ''))
             FROM inbox_items i
            WHERE i.workspace_id = c.workspace_id
              AND i.thread_key = c.thread_key
              AND NOT i.from_me
              AND i.author_platform_id = ${i.actorKey}::text
            ORDER BY i.platform_created_at DESC, i.id DESC
            LIMIT 1)`;
  return sql`
    UPDATE inbox_conversations c
       SET last_reaction_at = date_trunc('milliseconds', now()),
           last_reaction_emoji = ${i.emoji}::text,
           last_reaction_from_me = ${isOurs ? sql`true` : sql`false`},
           last_reaction_actor_label = ${label},
           last_reaction_item_id = ${i.itemIds[0]}::uuid,
           last_reaction_actor_key = ${i.actorKey}::text,
           updated_at = now()
     WHERE ${scope}
    RETURNING c.id
  `;
}

/**
 * Inbound and outbound reactions on DM messages. Every change tells an open
 * chat to refetch (`inbox.timeline.appended` without an entry), and records
 * the latest reaction on the list row (WhatsApp: "You reacted 😂 to: …").
 */
@Injectable()
export class InboxReactionsService {
  private readonly logger = new Logger(InboxReactionsService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly realtime: InboxRealtimeService,
  ) {}

  /**
   * Sets (or, with `emoji: null`, removes) one actor's reaction on a stored
   * DM message. True when a row changed. Changes nothing, and is not an
   * error, for a message we never stored, a deleted one, the same reaction
   * again, or an emoji we cannot read. Database errors propagate.
   */
  async applyReaction(input: ApplyReactionInput): Promise<boolean> {
    const emoji = normalizeReactionEmoji(input.emoji);
    if (emoji === undefined) {
      this.logger.debug(
        `Unreadable reaction on ${input.targetPlatformItemId} (channel ${input.channelId}); ignored`,
      );
      return false;
    }
    if (!input.targetPlatformItemId || !input.actorKey) return false;
    let onlyIfCurrent: string | undefined;
    if (input.onlyIfCurrent !== undefined) {
      // A condition we cannot read must never degrade into "no condition":
      // that would clear whatever the actor has now.
      const current = normalizeReactionEmoji(input.onlyIfCurrent);
      if (current === null || current === undefined) return false;
      onlyIfCurrent = current;
    }

    const rowIds = await resolveReactionTarget(this.db, {
      channelId: input.channelId,
      platformItemId: input.targetPlatformItemId,
      conversationId: input.conversationId,
    });
    if (rowIds.length === 0) return false;

    const rows: ChangedRow[] = await reactionUpdate(this.db, {
      rowIds,
      actorKey: input.actorKey,
      emoji,
      onlyIfCurrent,
    });
    if (rows.length === 0) return false;
    await this.updateList(rows, input.actorKey, emoji);
    await this.refresh(rows);
    return true;
  }

  /**
   * Records the change on each thread's list row, then tells the list, as a
   * sync does (`conversationChanged` + `countsChanged`). A thread with no
   * conversation row yet, or a removal of a reaction the row does not show,
   * changes nothing and emits nothing.
   */
  private async updateList(
    rows: ChangedRow[],
    actorKey: string,
    emoji: string | null,
  ): Promise<void> {
    const byThread = new Map<
      string,
      { workspaceId: string; threadKey: string; itemIds: string[] }
    >();
    for (const row of rows) {
      if (!row.threadKey) continue;
      const key = `${row.workspaceId}\u0000${row.threadKey}`;
      const entry = byThread.get(key) ?? {
        workspaceId: row.workspaceId,
        threadKey: row.threadKey,
        itemIds: [],
      };
      entry.itemIds.push(row.id);
      byThread.set(key, entry);
    }
    for (const t of byThread.values()) {
      const res = await this.db.execute<{ id: string }>(
        conversationReactionWrite({ ...t, actorKey, emoji }),
      );
      const changed = res.rows[0];
      if (!changed) continue;
      this.realtime.conversationChanged(t.workspaceId, changed.id);
      this.realtime.countsChanged(t.workspaceId);
    }
  }

  /**
   * Tells an open chat that a message changed somewhere else (an edit), so
   * it refetches. The message is found by its platform id or an alias; an
   * unknown one does nothing.
   */
  async notifyChanged(
    channelId: number,
    platformItemId: string,
  ): Promise<void> {
    const rows: ChangedRow[] = await this.db
      .select({
        id: inboxItems.id,
        workspaceId: inboxItems.workspaceId,
        threadKey: inboxItems.threadKey,
      })
      .from(inboxItems)
      .where(messageScope(channelId, platformItemId, undefined));
    await this.refresh(rows);
  }

  /** One entry-less timeline append per conversation the rows are in. */
  private async refresh(rows: ChangedRow[]): Promise<void> {
    const seen = new Set<string>();
    for (const row of rows) {
      if (!row.threadKey) continue;
      const key = `${row.workspaceId}\u0000${row.threadKey}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const conversationId = await conversationIdOf(this.db, {
        workspaceId: row.workspaceId,
        threadKey: row.threadKey,
      });
      if (!conversationId) continue;
      this.realtime.timelineAppended(
        row.workspaceId,
        conversationId,
        null,
        null,
      );
    }
  }
}
