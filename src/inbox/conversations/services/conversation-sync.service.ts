import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { DbType } from '../../../drizzle/db';
import { DRIZZLE } from '../../../drizzle/drizzle.module';
import {
  applyLifecycle,
  normalizeStatus,
  type ConversationStatus,
  type LifecycleState,
  type SyncIntent,
  type ThreadFacts,
} from '../lib/lifecycle';
import { replyWindowClosesAt } from '../lib/reply-window';
import { NOT_IMPORTED_RAW } from '../../lib/imported';
import { kindOfItem, type ConversationKind } from '../lib/thread-key';
import { discordChannelTitle } from '../lib/discord-title';
import { firstAttachmentKindSql } from '../lib/attachment-kind-sql';
import { InboxRealtimeService } from './inbox-realtime.service';

/** The list reaction (0118): written by the reaction path, ended by a newer message. */
const REACTION_COLUMNS = [
  'last_reaction_at',
  'last_reaction_emoji',
  'last_reaction_from_me',
  'last_reaction_actor_label',
  'last_reaction_item_id',
  'last_reaction_actor_key',
] as const;

type Tx = Parameters<Parameters<DbType['transaction']>[0]>[0];

/** Thrown by syncThreads AFTER every key was tried; lists the ones that failed. */
export class SyncThreadsError extends Error {
  constructor(
    readonly failures: Array<{ threadKey: string; error: unknown }>,
    readonly results: SyncResult[],
  ) {
    super(
      `conversation sync failed for ${failures.length} thread(s): ${failures
        .map((f) => f.threadKey)
        .join(', ')}`,
    );
    this.name = 'SyncThreadsError';
  }
}

export interface SyncResult {
  conversationId: string | null;
  created: boolean;
  removed: boolean;
  reopened: boolean;
  status: ConversationStatus | null;
}

type Ts = Date | string | null;

type FactsRow = {
  item_count: number;
  last_message_at: Ts;
  last_inbound_at: Ts;
  last_outbound_at: Ts;
  last_platform_outbound_at: Ts;
  unread_count: number;
  unanswered_inbound: number;
  open_legacy_inbound: number;
  all_archived: boolean | null;
  max_archived_at: Ts;
  post_id: string | null;
  latest_text: string | null;
  latest_from_me: boolean | null;
  latest_author_name: string | null;
  latest_author_handle: string | null;
  latest_platform: string | null;
  latest_channel_id: number | null;
  latest_type: string | null;
  latest_platform_post_id: string | null;
  /** First valid attachment kind of the latest item (attachmentsOf's rule). */
  latest_attachment_kind: string | null;
  /** Our insert time of the latest live item, as text: keeps the microseconds. */
  latest_created_at: string | null;
  snapshot_caption: string | null;
  snapshot_thumbnail: string | null;
  inbound_handle: string | null;
  inbound_name: string | null;
  inbound_avatar: string | null;
  inbound_platform_id: string | null;
  /** A first WhatsApp template's recipient (rcp): null once nothing carries one. */
  recipient_handle: string | null;
  recipient_name: string | null;
  latest_outbound_author: string | null;
  /** Discord guild facts (dg): null for a DM or an item stored before them. */
  discord_guild_id: string | null;
  discord_channel_name: string | null;
  discord_guild_name: string | null;
  discord_account_name: string | null;
};

type PrevRow = {
  id: string;
  /** Raw: an old process may still write 'to_reply' / 'done' (0111). */
  status: string;
  later_until: Ts;
  later_until_reply: boolean;
  assignee_user_id: string | null;
  assigned_by_user_id: string | null;
  assigned_at: Ts;
  last_inbound_at: Ts;
  last_outbound_at: Ts;
};

const toDate = (v: Ts): Date | null =>
  v === null ? null : v instanceof Date ? v : new Date(v);

const lockOf = (workspaceId: string, threadKey: string) =>
  sql`SELECT pg_advisory_xact_lock(hashtextextended(${workspaceId}::text || '|' || ${threadKey}::text, 0))`;

/**
 * The single write path for inbox_conversations: derives every column from the
 * thread's inbox_items, applies the lifecycle rules and upserts, all under a
 * per-thread advisory lock.
 */
@Injectable()
export class ConversationSyncService {
  private readonly logger = new Logger(ConversationSyncService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DbType,
    private readonly realtime: InboxRealtimeService,
  ) {}

  async syncThread(
    workspaceId: string,
    threadKey: string,
    intent: SyncIntent = { kind: 'refresh' },
    now: Date = new Date(),
    /** Many chats at once: the caller tells open screens itself, one time. */
    opts: { isQuiet?: boolean } = {},
  ): Promise<SyncResult> {
    const outcome = await this.db.transaction((tx) =>
      this.syncInTx(tx, workspaceId, threadKey, intent, now),
    );
    if (opts.isQuiet) return outcome.result;
    if (outcome.removedId !== null) {
      this.realtime.conversationRemoved(workspaceId, outcome.removedId);
      this.realtime.countsChanged(workspaceId);
    } else if (outcome.result.conversationId !== null) {
      this.realtime.conversationChanged(
        workspaceId,
        outcome.result.conversationId,
      );
      this.realtime.countsChanged(workspaceId);
    }
    return outcome.result;
  }

  /**
   * De-duplicated, sequential. One failing key does not strand the rest: every
   * key is tried, then a SyncThreadsError names the ones that failed.
   */
  async syncThreads(
    workspaceId: string,
    threadKeys: Iterable<string>,
    intent?: SyncIntent,
  ): Promise<SyncResult[]> {
    const results: SyncResult[] = [];
    const failures: Array<{ threadKey: string; error: unknown }> = [];
    for (const key of new Set(threadKeys)) {
      try {
        results.push(await this.syncThread(workspaceId, key, intent));
      } catch (error) {
        failures.push({ threadKey: key, error });
      }
    }
    if (failures.length > 0) throw new SyncThreadsError(failures, results);
    return results;
  }

  /**
   * R3: an item changed thread (a mention turned out to be a comment on a post
   * we know). Moves the old conversation's notes and scheduled replies to the
   * new one, then refreshes both.
   */
  async rekey(
    workspaceId: string,
    fromKey: string,
    toKey: string,
  ): Promise<void> {
    if (fromKey === toKey) return;
    // D1: the moved item already carries toKey, so this creates the target.
    // It must run BEFORE the transaction below: syncThread opens its own.
    await this.syncThread(workspaceId, toKey);

    await this.db.transaction(async (tx) => {
      for (const key of [fromKey, toKey].sort()) {
        await tx.execute(lockOf(workspaceId, key));
      }
      const ids = await tx.execute<{ id: string; thread_key: string }>(sql`
        SELECT id, thread_key FROM inbox_conversations
         WHERE workspace_id = ${workspaceId}::uuid
           AND thread_key IN (${fromKey}, ${toKey})
         FOR UPDATE
      `);
      const from = ids.rows.find((r) => r.thread_key === fromKey);
      const to = ids.rows.find((r) => r.thread_key === toKey);
      if (!from || !to) {
        this.logger.warn(
          `rekey ${fromKey} -> ${toKey} in ws=${workspaceId}: nothing to move (from=${!!from}, to=${!!to}); was the item re-keyed first?`,
        );
        return;
      }
      await tx.execute(sql`
        UPDATE inbox_notes SET conversation_id = ${to.id}::uuid
         WHERE conversation_id = ${from.id}::uuid
      `);
      await tx.execute(sql`
        UPDATE scheduled_inbox_messages
           SET inbox_conversation_id = ${to.id}::uuid,
               thread_key = ${toKey}
         WHERE inbox_conversation_id = ${from.id}::uuid
      `);
      await tx.execute(sql`
        UPDATE inbox_conversations t
           SET assignee_user_id = f.assignee_user_id,
               assigned_by_user_id = f.assigned_by_user_id,
               assigned_at = f.assigned_at
          FROM inbox_conversations f
         WHERE f.id = ${from.id}::uuid AND t.id = ${to.id}::uuid
           AND t.assignee_user_id IS NULL AND f.assignee_user_id IS NOT NULL
      `);
      await tx.execute(sql`
        UPDATE inbox_conversations
           SET assignee_user_id = NULL, assigned_by_user_id = NULL,
               assigned_at = NULL
         WHERE id = ${from.id}::uuid
      `);
    });

    await this.syncThread(workspaceId, fromKey);
    await this.syncThread(workspaceId, toKey);
  }

  private async syncInTx(
    tx: Tx,
    workspaceId: string,
    threadKey: string,
    intent: SyncIntent,
    now: Date,
  ): Promise<{ result: SyncResult; removedId: string | null }> {
    // 1. Serialise every sync of this thread, including the first insert.
    await tx.execute(lockOf(workspaceId, threadKey));

    // 2. Facts, in one aggregate plus the "latest row" subselects.
    const factsRes = await tx.execute<FactsRow>(sql`
      WITH agg AS (
        SELECT count(*)::int AS item_count,
               date_trunc('milliseconds', max(platform_created_at)) AS last_message_at,
               date_trunc('milliseconds', max(platform_created_at) FILTER (WHERE NOT from_me AND NOT is_hidden AND ${NOT_IMPORTED_RAW})) AS last_inbound_at,
               date_trunc('milliseconds', max(platform_created_at) FILTER (WHERE from_me)) AS last_outbound_at,
               date_trunc('milliseconds', max(platform_created_at) FILTER (WHERE from_me AND authored_by_user_id IS NULL AND ${NOT_IMPORTED_RAW})) AS last_platform_outbound_at,
               (count(*) FILTER (WHERE NOT from_me AND NOT is_hidden AND status = 'unread'
                                   AND ${NOT_IMPORTED_RAW}))::int AS unread_count,
               (count(*) FILTER (WHERE NOT from_me AND replied_at IS NULL
                                   AND metadata->>'deletedAt' IS NULL
                                   AND NOT is_hidden
                                   AND ${NOT_IMPORTED_RAW}))::int AS unanswered_inbound,
               (count(*) FILTER (WHERE NOT from_me AND NOT is_hidden
                                   AND status IN ('unread', 'needs_reply')
                                   AND ${NOT_IMPORTED_RAW}))::int AS open_legacy_inbound,
               bool_and(archived_at IS NOT NULL) AS all_archived,
               max(archived_at) AS max_archived_at,
               max(our_post_id::text)::uuid AS post_id
          FROM inbox_items
         WHERE workspace_id = ${workspaceId}::uuid AND thread_key = ${threadKey}
      ),
      latest AS (
        SELECT text AS latest_text, from_me AS latest_from_me,
               author_display_name AS latest_author_name,
               author_handle AS latest_author_handle,
               platform AS latest_platform, channel_id AS latest_channel_id,
               type AS latest_type, platform_post_id AS latest_platform_post_id,
               -- firstAttachmentKindSql: the first attachment the timeline
               -- would show, else an imported placeholder's kind (0115).
               ${firstAttachmentKindSql(sql`metadata`)} AS latest_attachment_kind,
               created_at::text AS latest_created_at
          FROM inbox_items
         WHERE workspace_id = ${workspaceId}::uuid AND thread_key = ${threadKey}
         ORDER BY is_hidden, platform_created_at DESC, id DESC
         LIMIT 1
      ),
      snap AS (
        SELECT metadata->'post'->>'caption' AS snapshot_caption,
               metadata->'post'->>'thumbnailUrl' AS snapshot_thumbnail
          FROM inbox_items
         WHERE workspace_id = ${workspaceId}::uuid AND thread_key = ${threadKey}
           AND jsonb_typeof(metadata->'post') = 'object'
           AND metadata->'post' <> '{}'::jsonb
         ORDER BY platform_created_at DESC, id DESC
         LIMIT 1
      ),
      inb AS (
        SELECT author_handle AS inbound_handle,
               author_display_name AS inbound_name,
               author_platform_id AS inbound_platform_id
          FROM inbox_items
         WHERE workspace_id = ${workspaceId}::uuid AND thread_key = ${threadKey}
           AND NOT from_me
         ORDER BY is_hidden, platform_created_at DESC, id DESC
         LIMIT 1
      ),
      -- The avatar of the newest inbound row that HAS one: a message whose
      -- profile fetch failed (no avatar) must not blank the conversation's.
      inav AS (
        SELECT author_avatar_url AS inbound_avatar
          FROM inbox_items
         WHERE workspace_id = ${workspaceId}::uuid AND thread_key = ${threadKey}
           AND NOT from_me
           AND NULLIF(btrim(author_avatar_url), '') IS NOT NULL
         ORDER BY is_hidden, platform_created_at DESC, id DESC
         LIMIT 1
      ),
      -- Who a new chat was started with: the latest of OUR items that names
      -- its recipient (a first WhatsApp template). It only fills in what no
      -- inbound row says: the customer's own row always wins.
      rcp AS (
        SELECT NULLIF(btrim(metadata->'recipient'->>'handle'), '') AS recipient_handle,
               NULLIF(btrim(metadata->'recipient'->>'name'), '') AS recipient_name
          FROM inbox_items
         WHERE workspace_id = ${workspaceId}::uuid AND thread_key = ${threadKey}
           AND from_me
           AND jsonb_typeof(metadata) = 'object'
           AND metadata ? 'recipient'
         ORDER BY platform_created_at DESC, id DESC
         LIMIT 1
      ),
      lo AS (
        SELECT authored_by_user_id AS latest_outbound_author
          FROM inbox_items
         WHERE workspace_id = ${workspaceId}::uuid AND thread_key = ${threadKey}
           AND from_me
         ORDER BY platform_created_at DESC, id DESC
         LIMIT 1
      ),
      -- A Discord guild channel: the latest guild item carrying a name wins,
      -- else the latest guild item (latestDiscordGuildMeta mirrors this). A
      -- /ask question carries its guildId but lives in the asker's DM: skip it.
      dg AS (
        SELECT i.metadata->>'guildId' AS discord_guild_id,
               NULLIF(btrim(i.metadata->>'channelName'), '') AS discord_channel_name,
               NULLIF(btrim(i.metadata->>'guildName'), '') AS discord_guild_name,
               ch.account_name AS discord_account_name
          FROM inbox_items i
          LEFT JOIN social_media_channels ch ON ch.id = i.channel_id
         WHERE i.workspace_id = ${workspaceId}::uuid AND i.thread_key = ${threadKey}
           AND i.platform = 'discord'
           AND NULLIF(i.metadata->>'guildId', '') IS NOT NULL
           AND (i.metadata->>'source') IS DISTINCT FROM 'slash:ask'
         ORDER BY (NULLIF(btrim(i.metadata->>'channelName'), '') IS NULL
                   AND NULLIF(btrim(i.metadata->>'guildName'), '') IS NULL),
                  i.platform_created_at DESC, i.id DESC
         LIMIT 1
      )
      SELECT agg.*, latest.*, snap.*, inb.*, inav.*, rcp.*, lo.*, dg.*
        FROM agg
        LEFT JOIN latest ON true
        LEFT JOIN snap ON true
        LEFT JOIN inb ON true
        LEFT JOIN inav ON true
        LEFT JOIN rcp ON true
        LEFT JOIN lo ON true
        LEFT JOIN dg ON true
    `);
    const f = factsRes.rows[0];

    // 3. Nothing left: drop the conversation.
    if (!f || Number(f.item_count) === 0) {
      // Notes, an assignment and scheduled replies must never be lost with the
      // last item: a rekey that failed leaves them on the old conversation
      // until its retry moves them. Keep the row until then, but nothing that
      // was derived from the vanished items may survive on it (C1: a YouTube
      // data-deletion request must not leave the commenter's words, name or the
      // post snapshot behind, nor keep them searchable). The row is archived so
      // it leaves every list and count; a later sync with items recomputes
      // every column, archived_at included.
      const kept = await tx.execute<{ id: string }>(sql`
        UPDATE inbox_conversations c
           SET last_snippet = NULL,
               last_attachment_kind = NULL,
               last_author_label = NULL,
               title = NULL,
               thumbnail_url = NULL,
               participant_handle = NULL,
               participant_name = NULL,
               participant_avatar_url = NULL,
               participant_platform_id = NULL,
               -- The list reaction (0118) names a person and a message
               -- that are gone too.
               last_reaction_at = NULL,
               last_reaction_emoji = NULL,
               last_reaction_from_me = NULL,
               last_reaction_actor_label = NULL,
               last_reaction_item_id = NULL,
               last_reaction_actor_key = NULL,
               search_text = '',
               unread_count = 0,
               item_count = 0,
               archived_at = COALESCE(c.archived_at, now()),
               updated_at = now()
         WHERE c.workspace_id = ${workspaceId}::uuid
           AND c.thread_key = ${threadKey}
           AND (c.assignee_user_id IS NOT NULL
                OR EXISTS (SELECT 1 FROM inbox_notes n
                            WHERE n.conversation_id = c.id)
                OR EXISTS (SELECT 1 FROM scheduled_inbox_messages m
                            WHERE m.inbox_conversation_id = c.id
                              AND m.status IN ('pending', 'sending', 'failed')))
        RETURNING c.id
      `);
      if (kept.rows.length > 0) {
        return {
          removedId: null,
          result: {
            conversationId: kept.rows[0].id,
            created: false,
            removed: false,
            reopened: false,
            status: null,
          },
        };
      }
      const del = await tx.execute<{ id: string }>(sql`
        DELETE FROM inbox_conversations
         WHERE workspace_id = ${workspaceId}::uuid AND thread_key = ${threadKey}
        RETURNING id
      `);
      const removedId = del.rows[0]?.id ?? null;
      return {
        removedId,
        result: {
          conversationId: removedId,
          created: false,
          removed: removedId !== null,
          reopened: false,
          status: null,
        },
      };
    }

    // 4. Derived columns.
    const lastInboundAt = toDate(f.last_inbound_at);
    const lastOutboundAt = toDate(f.last_outbound_at);
    const platform = f.latest_platform!;
    const kind: ConversationKind = kindOfItem({
      type: f.latest_type!,
      platformPostId: f.latest_platform_post_id,
    });
    // A chat we started (a first WhatsApp template) has no inbound row yet:
    // its recipient names it until the customer writes back.
    const participantName =
      kind === 'comment_thread' ? null : (f.inbound_name ?? f.recipient_name);
    const participantHandle =
      kind === 'comment_thread'
        ? null
        : (f.inbound_handle ?? f.recipient_handle);
    // A Discord guild channel holds many people: once its channel name is
    // known it is titled by the channel (`#general · Acme`). Without a channel
    // name (an item stored before names were kept, or a guild name alone) it
    // keeps the person's name: the bare server name would give every channel
    // of that server the same title. A real DM (no guildId) and a /ask DM keep
    // the person's name too.
    const discordTitle =
      platform === 'discord' &&
      kind !== 'comment_thread' &&
      f.discord_guild_id &&
      f.discord_channel_name
        ? discordChannelTitle({
            channelName: f.discord_channel_name,
            guildName: f.discord_guild_name,
            accountName: f.discord_account_name,
          })
        : null;
    const title =
      kind === 'comment_thread'
        ? f.snapshot_caption
        : (discordTitle ?? participantName ?? participantHandle);
    const closesAt = replyWindowClosesAt(platform, kind, lastInboundAt);
    const archivedAt = f.all_archived ? toDate(f.max_archived_at) : null;

    const facts: ThreadFacts = {
      kind,
      lastInboundAt,
      lastOutboundAt,
      lastPlatformOutboundAt: toDate(f.last_platform_outbound_at),
      lastOutboundAuthorId: f.latest_outbound_author,
      unansweredInbound: Number(f.unanswered_inbound),
      openLegacyInbound: Number(f.open_legacy_inbound),
    };

    // 5. Lifecycle against the stored row, then the upsert.
    const prevRes = await tx.execute<PrevRow>(sql`
      SELECT id, status, later_until, later_until_reply, assignee_user_id,
             assigned_by_user_id, assigned_at, last_inbound_at,
             last_outbound_at
        FROM inbox_conversations
       WHERE workspace_id = ${workspaceId}::uuid AND thread_key = ${threadKey}
       FOR UPDATE
    `);
    const p = prevRes.rows[0];
    const prev: LifecycleState | null = p
      ? {
          status: normalizeStatus(p.status),
          laterUntil: toDate(p.later_until),
          laterUntilReply: p.later_until_reply,
          assigneeUserId: p.assignee_user_id,
          assignedByUserId: p.assigned_by_user_id,
          assignedAt: toDate(p.assigned_at),
          lastInboundAt: toDate(p.last_inbound_at),
          lastOutboundAt: toDate(p.last_outbound_at),
        }
      : null;
    const { next, reopened } = applyLifecycle(prev, facts, intent, now);

    const lastSnippet = f.latest_text;
    const lastAuthorLabel = f.latest_author_name ?? f.latest_author_handle;
    const isPersonThread = kind !== 'comment_thread';
    const participantAvatar = isPersonThread ? f.inbound_avatar : null;
    const participantPlatformId = isPersonThread ? f.inbound_platform_id : null;
    // Several people: a Discord server channel (the dg row exists; /ask DMs
    // and real DMs have none).
    const isGroup = isPersonThread && f.discord_guild_id !== null;

    // last_reaction_* (0118) is written by the reaction path only, so a
    // resync keeps it. The one exception: a message we stored after the
    // reaction ends it. That is judged on created_at (our clock, like
    // last_reaction_at), never platform_created_at: WhatsApp and Telegram
    // send whole seconds and a retried or polled Meta message can be minutes
    // late, so a newer message can carry an older platform time.
    // last_activity_at is generated and follows both by itself.
    const endsReaction = sql`(${f.latest_created_at}::timestamptz > inbox_conversations.last_reaction_at)`;
    const keepUnlessEnded = (column: string) =>
      sql`${sql.identifier(column)} = CASE WHEN ${endsReaction} THEN NULL ELSE inbox_conversations.${sql.identifier(column)} END`;
    const up = await tx.execute<{ id: string; inserted: boolean }>(sql`
      INSERT INTO inbox_conversations (
        workspace_id, channel_id, platform, kind, thread_key, status,
        later_until, later_until_reply, assignee_user_id, assigned_by_user_id,
        assigned_at, unread_count, item_count, last_message_at, last_inbound_at, last_outbound_at,
        last_snippet, last_author_label, last_from_me, reply_window_closes_at,
        post_id, title, thumbnail_url, participant_handle, participant_name,
        participant_avatar_url, participant_platform_id, search_text,
        archived_at, is_group, last_attachment_kind
      ) VALUES (
        ${workspaceId}::uuid, ${f.latest_channel_id}::int, ${platform}, ${kind},
        ${threadKey}, ${next.status}, ${next.laterUntil}::timestamptz,
        ${next.laterUntilReply}, ${next.assigneeUserId}::uuid,
        ${next.assignedByUserId}::uuid, ${next.assignedAt}::timestamptz,
        ${Number(f.unread_count)}::int,
        ${Number(f.item_count)}::int, ${toDate(f.last_message_at)}::timestamptz,
        ${lastInboundAt}::timestamptz, ${lastOutboundAt}::timestamptz,
        ${lastSnippet}::text, ${lastAuthorLabel}::text,
        ${f.latest_from_me ?? false}, ${closesAt}::timestamptz,
        ${f.post_id}::uuid, ${title}::text, ${f.snapshot_thumbnail}::text,
        ${participantHandle}::text, ${participantName}::text,
        ${participantAvatar}::text, ${participantPlatformId}::text,
        lower(concat_ws(' ', ${title}::text, ${participantName}::text,
                        ${participantHandle}::text, ${lastSnippet}::text)),
        ${archivedAt}::timestamptz, ${isGroup},
        ${f.latest_attachment_kind}::text
      )
      ON CONFLICT (workspace_id, thread_key) DO UPDATE SET
        channel_id = EXCLUDED.channel_id,
        platform = EXCLUDED.platform,
        kind = EXCLUDED.kind,
        status = EXCLUDED.status,
        later_until = EXCLUDED.later_until,
        later_until_reply = EXCLUDED.later_until_reply,
        assignee_user_id = EXCLUDED.assignee_user_id,
        assigned_by_user_id = EXCLUDED.assigned_by_user_id,
        assigned_at = EXCLUDED.assigned_at,
        unread_count = EXCLUDED.unread_count,
        item_count = EXCLUDED.item_count,
        last_message_at = EXCLUDED.last_message_at,
        last_inbound_at = EXCLUDED.last_inbound_at,
        last_outbound_at = EXCLUDED.last_outbound_at,
        last_snippet = EXCLUDED.last_snippet,
        last_author_label = EXCLUDED.last_author_label,
        last_from_me = EXCLUDED.last_from_me,
        reply_window_closes_at = EXCLUDED.reply_window_closes_at,
        post_id = EXCLUDED.post_id,
        title = EXCLUDED.title,
        thumbnail_url = EXCLUDED.thumbnail_url,
        participant_handle = EXCLUDED.participant_handle,
        participant_name = EXCLUDED.participant_name,
        participant_avatar_url = EXCLUDED.participant_avatar_url,
        participant_platform_id = EXCLUDED.participant_platform_id,
        search_text = EXCLUDED.search_text,
        archived_at = EXCLUDED.archived_at,
        is_group = EXCLUDED.is_group,
        last_attachment_kind = EXCLUDED.last_attachment_kind,
        ${sql.join(REACTION_COLUMNS.map(keepUnlessEnded), sql`, `)},
        updated_at = now()
      RETURNING id, (xmax = 0) AS inserted
    `);
    const row = up.rows[0];

    // 6. Self-heal late links (D20): a scheduled reply created before this
    // conversation existed, or by the Planner's legacy shape (whose nested
    // replies may store the parent uuid as their key), joins it now, so the
    // Scheduled tab and its count see it. The same rule as 0052 step 4. Only
    // live rows: the (inbox_conversation_id, status) index keeps this cheap.
    await tx.execute(sql`
      UPDATE scheduled_inbox_messages s
         SET inbox_conversation_id = ${row.id}::uuid
       WHERE s.inbox_conversation_id IS NULL
         AND s.status IN ('pending', 'sending', 'failed')
         AND s.workspace_id = ${workspaceId}::uuid
         AND coalesce(
               (SELECT i.thread_key FROM inbox_items i
                 WHERE i.id = s.parent_item_id
                   AND i.workspace_id = s.workspace_id),
               s.thread_key) = ${threadKey}
    `);
    return {
      removedId: null,
      result: {
        conversationId: row.id,
        created: row.inserted,
        removed: false,
        reopened,
        status: next.status,
      },
    };
  }
}
