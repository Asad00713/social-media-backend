import {
  Injectable,
  Inject,
  Logger,
  BadRequestException,
} from '@nestjs/common';
import { REST, Routes } from 'discord.js';
import { and, eq, sql } from 'drizzle-orm';
import { DRIZZLE } from '../../drizzle/drizzle.module';
import { db as sharedDb, type DbType } from '../../drizzle/db';
import { socialMediaChannels } from '../../drizzle/schema/channels.schema';
import { fetchPublicMedia } from '../../common/net/public-fetch';
import { attachmentRefusal } from '../../common/net/attachment-refusal';

/** How long a "yes, this user is in that guild" answer is trusted. */
export const GUILD_MEMBER_TTL_MS = 10 * 60_000;
/** A "no" is trusted for a minute only: someone told "join my server"
 *  usually DMs again right after joining. */
export const GUILD_NON_MEMBER_TTL_MS = 60_000;
/** Upper bound on remembered answers; the oldest goes first. */
export const GUILD_MEMBER_CACHE_MAX = 10_000;

/**
 * The Discord channels a workspace chose for its inbox, read from a channel
 * row's metadata. Anything but an array of strings (missing, null, a value
 * written by hand) counts as none chosen: only DMs and mentions arrive.
 */
export function readInboxChannelIds(metadata: unknown): string[] {
  if (!metadata || typeof metadata !== 'object') return [];
  const ids = (metadata as Record<string, unknown>).inboxChannelIds;
  if (!Array.isArray(ids)) return [];
  return ids.every((id): id is string => typeof id === 'string') ? ids : [];
}

/**
 * An emoji as the reaction routes take it, before encoding: a custom one
 * (`<:name:id>`, `<a:name:id>` or `name:id`) as `name:id`, a Unicode one as
 * is. discord.js' `Routes` URL-encodes every argument that is not already
 * URL-safe (as `Message#react` relies on), so encoding here would double it.
 */
export function discordReactionEmoji(emoji: string): string {
  const custom = /^<?a?:?([\w~]+):(\d+)>?$/.exec(emoji.trim());
  if (custom) return `${custom[1]}:${custom[2]}`;
  return emoji;
}

/**
 * Discord REST client (uses the single shared bot token). Handles the OUTBOUND
 * surface for the Discord inbox: create/delete messages, fetch user profiles,
 * download attachments, and the bot-invite OAuth code exchange.
 *
 * The persistent Gateway connection lives in DiscordGatewayService — this
 * service is stateless request/response only. Its one database write is the
 * inbox channel choice (`saveInboxChannels`), checked against Discord first.
 */
@Injectable()
export class DiscordService {
  private readonly logger = new Logger(DiscordService.name);
  private readonly rest = new REST({ version: '10' }).setToken(
    process.env.DISCORD_BOT_TOKEN ?? '',
  );

  /** (guild:user) -> answer and when it was read. Map order = insert order. */
  private readonly memberCache = new Map<
    string,
    { member: boolean; at: number }
  >();

  // The default serves callers that build the service by hand (specs that
  // never touch the database); Nest always injects DRIZZLE, the same pool.
  constructor(@Inject(DRIZZLE) private readonly db: DbType = sharedDb) {}

  /**
   * Is `userId` a member of `guildId`? Read with the bot token from
   * `GET /guilds/{guild}/members/{user}` (a single-member read needs no
   * privileged intent). 404 (not a member, or no such guild) and 403 (the bot
   * is no longer in that guild) mean no. A yes is remembered for
   * GUILD_MEMBER_TTL_MS, a no for GUILD_NON_MEMBER_TTL_MS. Any other error
   * (429, 5xx, network) is not remembered and is thrown, so the caller can
   * retry rather than guess.
   */
  async isGuildMember(
    guildId: string,
    userId: string,
    now: number = Date.now(),
  ): Promise<boolean> {
    const key = `${guildId}:${userId}`;
    const hit = this.memberCache.get(key);
    const ttl = hit?.member ? GUILD_MEMBER_TTL_MS : GUILD_NON_MEMBER_TTL_MS;
    if (hit && now - hit.at < ttl) return hit.member;

    let member: boolean;
    try {
      await this.rest.get(Routes.guildMember(guildId, userId));
      member = true;
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status !== 404 && status !== 403) throw err;
      member = false;
    }

    this.memberCache.delete(key);
    if (this.memberCache.size >= GUILD_MEMBER_CACHE_MAX) {
      for (const oldest of this.memberCache.keys()) {
        this.memberCache.delete(oldest);
        break;
      }
    }
    this.memberCache.set(key, { member, at: now });
    return member;
  }

  /** Build a CDN avatar URL, or null when the user has no custom avatar. */
  avatarUrl(userId: string, avatarHash: string | null): string | null {
    if (!avatarHash) return null;
    return `https://cdn.discordapp.com/avatars/${userId}/${avatarHash}.png`;
  }

  /** Create a message in a channel (DM or guild). `messageReferenceId` makes it
   *  a reply, or a plain message when that one no longer exists. `files` are
   *  uploaded as attachments. */
  async createMessage(
    channelId: string,
    body: {
      content?: string;
      messageReferenceId?: string;
      files?: { name: string; data: Buffer; contentType?: string }[];
    },
  ): Promise<{ id: string; channelId: string }> {
    const payload: Record<string, any> = {};
    if (body.content) payload.content = body.content;
    if (body.messageReferenceId) {
      // A parent deleted on Discord would fail the send (and every retry):
      // `fail_if_not_exists: false` sends it as a plain message instead.
      // https://discord.com/developers/docs/resources/message#message-reference-structure
      payload.message_reference = {
        message_id: body.messageReferenceId,
        fail_if_not_exists: false,
      };
    }
    const res = (await this.rest.post(Routes.channelMessages(channelId), {
      body: payload,
      files: body.files?.map((f) => ({
        name: f.name,
        data: f.data,
        contentType: f.contentType,
      })),
    })) as { id: string; channel_id: string };
    return { id: res.id, channelId: res.channel_id };
  }

  /** Delete a message the bot authored. Returns true on success. */
  async deleteMessage(channelId: string, messageId: string): Promise<boolean> {
    await this.rest.delete(Routes.channelMessage(channelId, messageId));
    return true;
  }

  /**
   * Add (`on`) or remove the bot's own reaction. The emoji goes in the path
   * URL-encoded ("or the request will fail with 10014: Unknown Emoji"), which
   * `Routes` does; a custom emoji as `name:id`.
   * https://discord.com/developers/docs/resources/message#create-reaction
   * https://discord.com/developers/docs/resources/message#delete-own-reaction
   */
  async setOwnReaction(
    channelId: string,
    messageId: string,
    emoji: string,
    on: boolean,
  ): Promise<void> {
    const route = Routes.channelMessageOwnReaction(
      channelId,
      messageId,
      discordReactionEmoji(emoji),
    );
    if (on) await this.rest.put(route);
    else await this.rest.delete(route);
  }

  /**
   * Replace the content of a message the bot authored (only the author may).
   * https://discord.com/developers/docs/resources/message#edit-message
   */
  async editMessage(
    channelId: string,
    messageId: string,
    content: string,
  ): Promise<void> {
    await this.rest.patch(Routes.channelMessage(channelId, messageId), {
      body: { content },
    });
  }

  /** Open (or fetch the existing) DM channel with a user. Used by the `/ask`
   *  slash command so the question + the team's replies thread as a normal DM
   *  conversation. Works because the user shares a guild with the bot. Returns
   *  the DM channel id (used as the inbox conversationId). */
  async openDmChannel(userId: string): Promise<string> {
    const dm = (await this.rest.post(Routes.userChannels(), {
      body: { recipient_id: userId },
    })) as { id: string };
    return dm.id;
  }

  /** List the TEXT channels of a guild the bot is in (type 0 = GUILD_TEXT,
   *  type 5 = GUILD_ANNOUNCEMENT — both accept messages). Used by the compose
   *  surface to let the user pick where to post. */
  async listGuildChannels(
    guildId: string,
  ): Promise<{ id: string; name: string; type: number }[]> {
    const channels = (await this.rest.get(Routes.guildChannels(guildId))) as {
      id: string;
      name: string;
      type: number;
    }[];
    return channels
      .filter((c) => c.type === 0 || c.type === 5)
      .map((c) => ({ id: c.id, name: c.name, type: c.type }));
  }

  /**
   * Save which text channels of `guildId` reach the inbox of the channel row
   * `channelRowId`. Every id must be a text channel of that server, as
   * `listGuildChannels` reads it now: one from another server, a voice
   * channel or an unknown id is a 400 and nothing is written. Duplicates are
   * dropped, the order kept. Only `metadata.inboxChannelIds` changes; every
   * other metadata key is left as it is. Returns the ids saved.
   */
  async saveInboxChannels(
    channelRowId: number,
    guildId: string,
    ids: string[],
  ): Promise<string[]> {
    const unique = [...new Set(ids)];
    if (unique.length > 0) {
      const text = new Set(
        (await this.listGuildChannels(guildId)).map((c) => c.id),
      );
      const unknown = unique.filter((id) => !text.has(id));
      if (unknown.length > 0) {
        throw new BadRequestException(
          `Not a text channel of this Discord server: ${unknown.join(', ')}`,
        );
      }
    }

    const current = socialMediaChannels.metadata;
    await this.db
      .update(socialMediaChannels)
      .set({
        // A row whose metadata is not an object (SQL NULL, JSON null) starts
        // from {}: jsonb_set cannot set a key inside a scalar.
        metadata: sql`jsonb_set(
          CASE WHEN jsonb_typeof(${current}) = 'object' THEN ${current} ELSE '{}'::jsonb END,
          '{inboxChannelIds}',
          ${JSON.stringify(unique)}::jsonb
        )`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(socialMediaChannels.id, channelRowId),
          eq(socialMediaChannels.platform, 'discord'),
          eq(socialMediaChannels.platformAccountId, guildId),
        ),
      );
    return unique;
  }

  /** Create a new text channel in a guild. Requires the bot to have the
   *  MANAGE_CHANNELS permission (granted at invite time via the permissions
   *  bitfield — existing bots must reconnect to gain it). */
  async createGuildChannel(
    guildId: string,
    name: string,
  ): Promise<{ id: string; name: string }> {
    const created = (await this.rest.post(Routes.guildChannels(guildId), {
      body: { name, type: 0 },
    })) as { id: string; name: string };
    return { id: created.id, name: created.name };
  }

  /** List the most recent messages in a channel (newest first), for reading.
   *  Requires READ_MESSAGE_HISTORY; content needs the message-content intent
   *  (already enabled for the gateway). `limit` is clamped to 1-50. */
  async listChannelMessages(
    channelId: string,
    limit = 10,
  ): Promise<
    {
      id: string;
      authorName: string;
      bot: boolean;
      content: string;
      timestamp: string;
    }[]
  > {
    const query = new URLSearchParams({
      limit: String(Math.min(Math.max(limit, 1), 50)),
    });
    const msgs = (await this.rest.get(Routes.channelMessages(channelId), {
      query,
    })) as {
      id: string;
      content: string;
      timestamp: string;
      author: {
        username: string;
        global_name?: string | null;
        bot?: boolean;
      };
    }[];
    return msgs.map((m) => ({
      id: m.id,
      authorName: m.author.global_name || m.author.username,
      bot: Boolean(m.author.bot),
      content: m.content,
      timestamp: m.timestamp,
    }));
  }

  /** Fetch a user's public profile for inbox author display. */
  async getUser(userId: string): Promise<{
    id: string;
    username: string;
    globalName: string | null;
    avatarUrl: string | null;
  } | null> {
    try {
      const u = (await this.rest.get(Routes.user(userId))) as {
        id: string;
        username: string;
        global_name: string | null;
        avatar: string | null;
      };
      return {
        id: u.id,
        username: u.username,
        globalName: u.global_name,
        avatarUrl: this.avatarUrl(u.id, u.avatar),
      };
    } catch (err) {
      this.logger.warn(`getUser failed for ${userId}: ${String(err)}`);
      return null;
    }
  }

  /**
   * Download an attachment: a Discord CDN url on ingest, or a client-supplied
   * url when the user sends a DM with files. Either way it goes through the
   * SSRF guard (public hosts only, every redirect re-checked).
   */
  async downloadAttachment(
    url: string,
  ): Promise<{ buffer: Buffer; contentType: string }> {
    // A refused URL is a 400 with plain copy; other errors pass through.
    try {
      const res = await fetchPublicMedia(url);
      if (!res.ok) {
        throw new BadRequestException(`Discord attachment fetch ${res.status}`);
      }
      const contentType =
        res.headers.get('content-type')?.split(';')[0]?.trim() ??
        'application/octet-stream';
      return { buffer: Buffer.from(await res.arrayBuffer()), contentType };
    } catch (err) {
      throw attachmentRefusal(err) ?? err;
    }
  }

  /** Exchange the bot-invite OAuth code for the guild the bot was added to.
   *  The token response carries the full `guild` object (id/name/icon) so we
   *  can label the channel without a follow-up REST call. */
  async exchangeOAuthCode(
    code: string,
    redirectUri: string,
  ): Promise<{
    guildId: string;
    guildName: string | null;
    guildIconUrl: string | null;
    accessToken: string;
  }> {
    const params = new URLSearchParams({
      client_id: process.env.DISCORD_CLIENT_ID ?? '',
      client_secret: process.env.DISCORD_CLIENT_SECRET ?? '',
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
    });
    const res = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
    });
    const data = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      guild?: { id?: string; name?: string; icon?: string | null };
    };
    const guild = data.guild;
    if (!res.ok || !guild?.id) {
      throw new BadRequestException('Discord OAuth exchange failed');
    }
    return {
      guildId: guild.id,
      guildName: guild.name ?? null,
      guildIconUrl: guild.icon
        ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png`
        : null,
      accessToken: data.access_token ?? '',
    };
  }
}
