import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { and, eq, inArray } from 'drizzle-orm';
import { liveChannel } from '../../channels/lib/live-channel';
import { db } from '../../drizzle/db';
import { inboxItems, socialMediaChannels } from '../../drizzle/schema';
import { QUEUES } from '../../queue/queue.module';
import { InboxService } from '../inbox.service';
import {
  InboxReactionsService,
  OUR_REACTION_KEY,
} from '../services/inbox-reactions.service';
import { DiscordService } from '../../channels/services/discord.service';
import { CloudflareR2Service } from '../../media/cloudflare-r2.service';
import type { R2MediaKind } from '../../media/cloudflare-r2.service';
import { pickDmRows } from './discord-dm-routing';
import { keepsGuildMessage } from './discord-inbox-filter';

type DiscordJobType = 'create' | 'update' | 'delete' | 'ask' | 'reaction';

/** How long a delete that found no message waits before its one retry. The
 *  create it raced may still be rehosting attachments (concurrency 5). */
export const DELETE_RETRY_DELAY_MS = 30_000;

/** Map a Discord attachment content-type to our R2 storage kind + the DM
 *  attachment kind the inbox UI renders. */
export function classifyDiscordAttachment(contentType?: string): {
  r2Kind: R2MediaKind;
  dmKind: 'image' | 'video' | 'audio' | 'voice' | 'file';
} {
  const mime = (contentType ?? '').toLowerCase();
  if (mime.startsWith('image/')) return { r2Kind: 'image', dmKind: 'image' };
  if (mime.startsWith('video/')) return { r2Kind: 'video', dmKind: 'video' };
  if (mime.startsWith('audio/')) return { r2Kind: 'voice', dmKind: 'voice' };
  return { r2Kind: 'file', dmKind: 'file' };
}

/** The edit time the gateway forwarded; now when absent (an old-shape job)
 *  or unreadable. */
function editedAtOf(v: unknown): Date {
  const at = typeof v === 'string' ? new Date(v) : null;
  return at && !Number.isNaN(at.getTime()) ? at : new Date();
}

/**
 * Consumes `DISCORD_INGEST` jobs enqueued by `DiscordGatewayService`.
 *
 * Handles:
 *   - `create` → upsert the message into `inbox_items`, its text as Discord
 *     shows it (`clean_content`), the raw text kept in `metadata.rawContent`.
 *   - `update` → an edit rewrites the stored text (and stamps `editedAt`); an
 *     update of a message never stored upserts it like a create.
 *   - `delete` → soft-delete the matching row.
 *   - `ask` → the /ask slash command, threaded as a DM.
 *   - `reaction` → set / clear the reacting user's emoji on a stored message.
 *
 * A guild message reaches a workspace only when its row chose the channel (or
 * the thread's parent), or the message mentions the bot ({@link keepsGuildMessage}).
 *
 * Discord uses the single shared bot token (via `DiscordService`) for all REST
 * calls, so there is no per-channel token to decrypt here.
 */
// 5 at once: one slow attachment rehost no longer holds every other
// message. Two jobs of one thread are safe: syncThread locks per thread.
@Processor(QUEUES.DISCORD_INGEST, { concurrency: 5 })
export class DiscordIngestProcessor extends WorkerHost {
  private readonly logger = new Logger(DiscordIngestProcessor.name);

  constructor(
    private readonly inbox: InboxService,
    private readonly discord: DiscordService,
    private readonly r2: CloudflareR2Service,
    @InjectQueue(QUEUES.DISCORD_INGEST) private readonly queue: Queue,
    private readonly reactions: InboxReactionsService,
  ) {
    super();
  }

  async process(
    job: Job<{ type: DiscordJobType; message: any }>,
  ): Promise<void> {
    const { type, message: msg } = job.data;
    if (type === 'reaction') {
      await this.applyReaction(msg);
      return;
    }

    // During process(), attemptsMade counts only the attempts that already
    // failed, so this run is the last when one more reaches the limit.
    const lastTry = job.attemptsMade + 1 >= (job.opts?.attempts ?? 1);
    const resolved = await this.resolveChannels(msg, type, lastTry);
    const retried = (msg as { retried?: boolean }).retried === true;
    const guildId = (msg as { guild_id?: string }).guild_id;
    if (resolved.length === 0) {
      // The first message of a new DM thread can be deleted before its create
      // lands: no row holds the conversation yet. Retry like any missed delete.
      if (type === 'delete' && !guildId && !retried) {
        await this.requeueDelete(msg);
        return;
      }
      if (guildId) {
        this.logger.warn(
          `No Discord channel row for guild ${guildId} — skipping`,
        );
      }
      return;
    }

    // Each workspace linked to the guild keeps only the channels it chose (or
    // a mention of the bot). A DM is routed by resolveDmChannels instead.
    const channels = guildId
      ? resolved.filter((row) =>
          keepsGuildMessage(
            row as { metadata: Record<string, unknown> | null },
            msg,
            type,
          ),
        )
      : resolved;

    // Fan out to EVERY workspace this guild is connected to (a guild can be
    // linked by more than one workspace); a single-row lookup would drop the
    // message for the others.
    let missed = false;
    for (const channel of channels) {
      const found = await this.ingestForChannel(channel, type, msg);
      if (found === false) missed = true;
    }

    // Five jobs run at once, so a delete can beat the create of its own
    // message (still rehosting attachments) and find nothing. Retry it once,
    // later, so a message deleted on Discord does not stay in the inbox.
    if (type === 'delete' && missed && !retried) {
      await this.requeueDelete(msg);
    }
  }

  /**
   * A reaction added or removed on Discord. Only rows already stored change,
   * so every live row of the server (or, in a DM, every row holding the
   * conversation) is offered it; the channel filter is not needed. One
   * emoji per user: a removal clears it only while it is still that emoji,
   * so removing an older one keeps the newer one shown. A reaction our bot
   * made (from the inbox) is 'me'.
   */
  private async applyReaction(msg: {
    id?: string;
    channel_id?: string;
    guild_id?: string;
    user_id?: string;
    is_self?: boolean;
    emoji?: string;
    action?: 'add' | 'remove';
  }): Promise<void> {
    if (!msg.id || !msg.channel_id || !msg.user_id || !msg.emoji) return;
    const rows = await this.resolveChannels(msg, 'reaction');
    const actorKey = msg.is_self === true ? OUR_REACTION_KEY : msg.user_id;
    for (const channel of rows) {
      await this.reactions.applyReaction({
        channelId: channel.id,
        targetPlatformItemId: msg.id,
        actorKey,
        emoji: msg.action === 'remove' ? null : msg.emoji,
        ...(msg.action === 'remove' ? { onlyIfCurrent: msg.emoji } : {}),
        conversationId: msg.channel_id,
      });
    }
  }

  /** Run a delete once more, DELETE_RETRY_DELAY_MS later. */
  private async requeueDelete(msg: object): Promise<void> {
    await this.queue.add(
      'delete',
      { type: 'delete', message: { ...msg, retried: true } },
      {
        delay: DELETE_RETRY_DELAY_MS,
        removeOnComplete: true,
        removeOnFail: 50,
      },
    );
  }

  /** Ingest one Discord gateway event into a single channel/workspace. Called
   *  once per matching channel by {@link process}. A delete returns whether it
   *  found the message. */
  private async ingestForChannel(
    channel: { id: number; workspaceId: string },
    type: 'create' | 'update' | 'delete' | 'ask',
    msg: any,
  ): Promise<boolean | void> {
    if (type === 'delete') {
      return this.inbox.softDeleteDmByPlatformItemId({
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        platformItemId: msg.id,
      });
    }

    // `/ask` slash command — open a DM channel with the asker so the question
    // and the team's replies thread as a normal DM conversation, then ingest
    // the question as the first inbound message. Replies sent from the inbox go
    // back to the member via that DM channel (DiscordDmAdapter.sendDm).
    if (type === 'ask') {
      const asker = msg.author ?? {};
      const dmChannelId = await this.discord.openDmChannel(asker.id);
      await this.inbox.upsertDm({
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        platform: 'discord',
        conversationId: dmChannelId,
        platformItemId: msg.interaction_id,
        authorPlatformId: asker.id ?? null,
        authorHandle: asker.username ?? null,
        authorDisplayName: asker.global_name ?? asker.username ?? null,
        authorAvatarUrl: this.discord.avatarUrl(asker.id, asker.avatar ?? null),
        text: msg.text ?? '',
        fromMe: false,
        platformCreatedAt: new Date(),
        metadata: { guildId: msg.guild_id ?? null, source: 'slash:ask' },
      });
      return;
    }

    // `clean_content` reads `@Schedura`, not `<@1517…>`. A job queued by the
    // gateway before the field existed falls back to the raw text.
    const text: string = msg.clean_content ?? msg.content ?? '';

    // Not an edit (`edited_timestamp: null` — an embed resolved, a pin): the
    // stored message is unchanged, so stop before the attachments are rehosted
    // to R2 again (the upsert would never store them: orphaned objects). A job
    // from the old gateway has no edited_timestamp at all and keeps the path
    // below.
    if (type === 'update' && msg.edited_timestamp === null) return;

    // An edit rewrites the stored text. A message never stored (or deleted):
    // fall through to the upsert, which leaves a stored text alone.
    if (type === 'update') {
      const edited = await this.inbox.editDmByPlatformItemId({
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        platformItemId: msg.id,
        text,
        editedAt: editedAtOf(msg.edited_timestamp),
      });
      if (edited) return;
    }

    const author = msg.author ?? {};
    const avatarUrl = this.discord.avatarUrl(author.id, author.avatar ?? null);

    // Rehost attachments to R2 for permanence + consistency with other
    // platforms. Per-file failure logs + drops that file only, never the message.
    const rehosted: {
      kind: 'image' | 'video' | 'audio' | 'voice' | 'file';
      url: string;
      contentType?: string;
      name: string | null;
      size: number;
    }[] = [];
    const rawAttachments: any[] = Array.isArray(msg.attachments)
      ? msg.attachments
      : [];
    for (const a of rawAttachments) {
      try {
        const { buffer, contentType } = await this.discord.downloadAttachment(
          a.url,
        );
        const finalType = a.content_type ?? contentType;
        const { r2Kind, dmKind } = classifyDiscordAttachment(finalType);
        const { publicUrl } = await this.r2.uploadBuffer({
          kind: r2Kind,
          workspaceId: channel.workspaceId,
          buffer,
          contentType: finalType,
          filename: a.filename ?? `discord-${a.id}`,
        });
        rehosted.push({
          kind: dmKind,
          url: publicUrl,
          contentType: finalType as string | undefined,
          // The `discord-<id>` fallback above is only an R2 key, never a name.
          name: fileNameOf(a as { filename?: unknown }),
          // The bytes we stored, not the size Discord reported.
          size: buffer.length,
        });
      } catch (err) {
        this.logger.error(
          `Failed to rehost Discord attachment ${a.id ?? '?'}: ${String(err)}`,
        );
      }
    }

    await this.inbox.upsertDm({
      workspaceId: channel.workspaceId,
      channelId: channel.id,
      platform: 'discord',
      conversationId: msg.channel_id,
      platformItemId: msg.id,
      platformParentId: msg.referenced_message_id ?? null,
      authorPlatformId: author.id ?? null,
      authorHandle: author.username ?? null,
      authorDisplayName: author.global_name ?? author.username ?? null,
      authorAvatarUrl: avatarUrl,
      text,
      fromMe: false,
      platformCreatedAt: new Date(msg.timestamp),
      metadata: {
        guildId: msg.guild_id ?? null,
        channelName: msg.channel_name ?? null,
        guildName: msg.guild_name ?? null,
        rawContent: msg.content ?? '',
      },
      attachments: rehosted.length > 0 ? rehosted : undefined,
    });
  }

  /** Resolve the Schedura channel rows for an event. Guild messages fan out to
   *  EVERY live channel mapped to `guild_id`. A DM has no guild: see
   *  {@link resolveDmChannels}. */
  private async resolveChannels(
    msg: { guild_id?: string; channel_id?: string; author?: { id?: string } },
    type: DiscordJobType,
    lastTry = true,
  ) {
    if (msg.guild_id) {
      return db
        .select()
        .from(socialMediaChannels)
        .where(
          and(
            eq(socialMediaChannels.platform, 'discord'),
            eq(socialMediaChannels.platformAccountId, msg.guild_id),
            // A disconnected server (history) ingests nothing new.
            liveChannel(),
          ),
        );
    }
    return this.resolveDmChannels(msg, type, lastTry);
  }

  /**
   * A DM to the shared bot carries no guild. It used to go to the most
   * recently connected Discord row of ANY workspace, so one customer's DMs
   * could land in another customer's inbox. Now it goes only to live rows
   * whose server has the sender as a member, preferring the rows that already
   * hold this conversation ({@link pickDmRows}).
   *
   * A delete carries no author, so it goes to the rows holding the
   * conversation and nowhere else.
   *
   * A membership check that errors (429, 5xx) fails the job so BullMQ retries
   * it. On the last attempt a server still erroring counts as "not a member"
   * (fails closed for privacy), so one broken server never blocks the DM for
   * the servers that answered.
   */
  private async resolveDmChannels(
    msg: { channel_id?: string; author?: { id?: string } },
    type: DiscordJobType,
    lastTry: boolean,
  ) {
    const rows = await db
      .select()
      .from(socialMediaChannels)
      .where(and(eq(socialMediaChannels.platform, 'discord'), liveChannel()));
    if (rows.length === 0 || !msg.channel_id) return [];

    const holdingRes = await db
      .selectDistinct({ channelId: inboxItems.channelId })
      .from(inboxItems)
      .where(
        and(
          eq(inboxItems.platform, 'discord'),
          eq(inboxItems.conversationId, msg.channel_id),
          inArray(
            inboxItems.channelId,
            rows.map((r) => r.id),
          ),
        ),
      );
    const holding = new Set(holdingRes.map((r) => r.channelId));

    // A delete or a reaction carries no author (a reaction's user is not the
    // message's author): only the rows holding the conversation.
    const authorId = msg.author?.id;
    if (type === 'delete' || type === 'reaction' || !authorId) {
      return rows.filter((r) => holding.has(r.id));
    }

    const checks = await Promise.allSettled(
      rows.map((r) =>
        r.platformAccountId
          ? this.discord.isGuildMember(r.platformAccountId, authorId)
          : Promise.resolve(false),
      ),
    );
    const failed = checks.find(
      (c): c is PromiseRejectedResult => c.status === 'rejected',
    );
    if (failed && !lastTry) throw failed.reason;
    if (failed) {
      this.logger.warn(
        `Discord DM from ${authorId}: membership check still failing on the last attempt; those servers are skipped`,
      );
    }
    const isMember = checks.map((c) => c.status === 'fulfilled' && c.value);
    const picked = pickDmRows(
      rows.filter((_, k) => isMember[k]),
      holding,
    );
    if (picked.length === 0) {
      this.logger.warn(
        `Discord DM from ${authorId} in ${msg.channel_id} matches no connected server — dropped`,
      );
    }
    return picked;
  }
}

/** The file name Discord gave, or null when the attachment has none. */
function fileNameOf(a: { filename?: unknown }): string | null {
  return typeof a.filename === 'string' && a.filename !== ''
    ? a.filename
    : null;
}
