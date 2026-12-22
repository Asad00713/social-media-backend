import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import {
  Client,
  GatewayIntentBits,
  Events,
  Partials,
  ApplicationCommandOptionType,
  MessageFlags,
} from 'discord.js';
import { QUEUES } from '../../queue/queue.module';

/** Normalized message shape forwarded to the ingest queue (decoupled from the
 *  discord.js object graph so the ingest processor never imports discord.js). */
interface RawDiscordMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  author: {
    id: string;
    bot: boolean;
    username: string;
    global_name: string | null;
    avatar: string | null;
  };
  content: string;
  /** `content` as Discord shows it: `<@1517…>` → `@Schedura`, `<#…>` →
   *  `#general`. Falls back to `content` when discord.js cannot build it. */
  clean_content: string;
  /** The channel's (or thread's) name; null in a DM or when uncached. */
  channel_name: string | null;
  guild_name: string | null;
  /** A thread message's parent channel id (the channel a workspace chooses);
   *  null outside threads. */
  parent_channel_id: string | null;
  /** True when the message mentions our bot. Always set by this gateway; a job
   *  queued before the field existed lacks it (see keepsGuildMessage). */
  mentions_bot: boolean;
  /** When the text was last edited (ISO), null if never. An `update` with null
   *  is not an edit (an embed resolved, a pin). */
  edited_timestamp: string | null;
  mentions: { id: string }[];
  attachments: {
    id: string;
    url: string;
    filename: string;
    content_type?: string;
    /** Bytes as Discord reports them. Carried for context only: the inbox
     *  stores the size of what it rehosted. Absent on jobs queued before. */
    size?: number;
  }[];
  referenced_message_id?: string | null;
  timestamp: string;
}

/** A reaction added or removed, forwarded to the ingest queue. */
export interface RawDiscordReaction {
  /** The message reacted to. */
  id: string;
  channel_id: string;
  guild_id?: string;
  /** Who reacted. */
  user_id: string;
  /** True when our bot reacted (a reaction sent from the inbox, echoed). */
  is_self: boolean;
  /** The unicode emoji. */
  emoji: string;
  action: 'add' | 'remove';
}

const REACTION_EVENTS: Record<string, RawDiscordReaction['action']> = {
  MESSAGE_REACTION_ADD: 'add',
  MESSAGE_REACTION_REMOVE: 'remove',
};

/**
 * A gateway dispatch as a reaction to forward, or null for anything else.
 * Read from the raw packet, not discord.js's `messageReactionAdd`: that one
 * fires for an uncached message only with the Message partial, and turning
 * that partial on would also change how every uncached message update and
 * delete arrives. A custom server emoji (`emoji.id` set) is skipped: the
 * inbox cannot draw it, and `<:name:id>` text would show as a raw code.
 * Docs: discord.com/developers/docs/events/gateway-events#message-reaction-add
 */
export function toRawReaction(
  packet: unknown,
  botUserId: string,
): RawDiscordReaction | null {
  if (typeof packet !== 'object' || packet === null) return null;
  const { t, d } = packet as { t?: unknown; d?: unknown };
  const action = typeof t === 'string' ? REACTION_EVENTS[t] : undefined;
  if (!action || typeof d !== 'object' || d === null) return null;
  const data = d as Record<string, unknown>;
  const emoji = (data.emoji ?? {}) as { id?: unknown; name?: unknown };
  if (emoji.id != null) return null;
  const { message_id, channel_id, user_id, guild_id } = data;
  if (
    typeof emoji.name !== 'string' ||
    emoji.name === '' ||
    typeof message_id !== 'string' ||
    typeof channel_id !== 'string' ||
    typeof user_id !== 'string'
  ) {
    return null;
  }
  return {
    id: message_id,
    channel_id,
    ...(typeof guild_id === 'string' ? { guild_id } : {}),
    user_id,
    is_self: botUserId !== '' && user_id === botUserId,
    emoji: emoji.name,
    action,
  };
}

/**
 * Owns the single persistent Discord Gateway (WebSocket) connection for the
 * whole platform. discord.js manages heartbeat / resume / reconnect internally.
 *
 * Receives MESSAGE_CREATE / UPDATE / DELETE and MESSAGE_REACTION_ADD /
 * REMOVE, filters messages to DMs + bot @mentions
 * (every guild message with DISCORD_INGEST_CHANNEL_MESSAGES=true), and enqueues
 * a normalized payload to DISCORD_INGEST. Which channels a workspace keeps is
 * decided by the ingest processor. It never touches the DB, which keeps it thin
 * and trivially extractable into a dedicated worker later.
 *
 * Starts ONLY when `DISCORD_GATEWAY_ENABLED === 'true'` so exactly one running
 * instance opens the connection (Discord disconnects a second IDENTIFY).
 */
@Injectable()
export class DiscordGatewayService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DiscordGatewayService.name);
  private client: Client | null = null;
  private botUserId = '';
  /** When true, ingest ALL guild channel messages (not just @mentions). Requires
   *  the privileged Message Content intent enabled in the Discord Developer Portal. */
  private ingestChannelMessages = false;

  constructor(
    @InjectQueue(QUEUES.DISCORD_INGEST) private readonly queue: Queue,
  ) {}

  /** Pure filter: ingest DMs to the bot, or guild messages mentioning the bot.
   *  When `ingestAllGuildMessages` is on, ingest every guild channel message.
   *  Never ingest the bot's own messages. */
  shouldIngest(
    msg: {
      guild_id?: string;
      author: { id: string; bot: boolean };
      mentions: { id: string }[];
    },
    botUserId: string,
    ingestAllGuildMessages = false,
  ): boolean {
    if (msg.author.bot && msg.author.id === botUserId) return false;
    if (!msg.guild_id) return true; // DM channel
    if (ingestAllGuildMessages) return true; // every channel message
    return msg.mentions.some((m) => m.id === botUserId);
  }

  async onModuleInit(): Promise<void> {
    if (process.env.DISCORD_GATEWAY_ENABLED !== 'true') {
      this.logger.log(
        'DISCORD_GATEWAY_ENABLED!=true — Discord gateway not started on this instance',
      );
      return;
    }

    // DMs + @mentions work WITHOUT the privileged Message Content intent (Discord
    // exempts them). To ingest ALL channel messages we additionally request the
    // MessageContent intent — gated behind DISCORD_INGEST_CHANNEL_MESSAGES so the
    // bot never requests a disallowed intent (which fails login) unless the Portal
    // toggle is on. Enable order: Portal "Message Content Intent" ON → set the env
    // flag → restart. (At 100+ servers Discord requires review for this intent.)
    this.ingestChannelMessages =
      process.env.DISCORD_INGEST_CHANNEL_MESSAGES === 'true';

    const intents = [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
      // Reactions on messages in the inbox. Not privileged: no Portal toggle.
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.DirectMessageReactions,
    ];
    if (this.ingestChannelMessages) {
      intents.push(GatewayIntentBits.MessageContent);
      this.logger.log(
        'DISCORD_INGEST_CHANNEL_MESSAGES=true — requesting MessageContent intent (all channel messages will be ingested)',
      );
    }

    this.client = new Client({
      intents,
      // Required to receive DMs (the DM channel is otherwise uncached).
      partials: [Partials.Channel],
    });

    this.client.once(Events.ClientReady, (c) => {
      this.botUserId = c.user.id;
      this.logger.log(`Discord gateway ready as ${c.user.tag} (${c.user.id})`);
      // Register the /ask command in every guild the bot is already in.
      // Guild-scoped commands appear instantly (global ones take up to 1h).
      for (const [guildId] of c.guilds.cache) {
        void this.registerAskCommand(guildId);
      }
    });

    // Register /ask for any guild the bot is added to after startup.
    this.client.on(Events.GuildCreate, (g) => {
      void this.registerAskCommand(g.id);
    });

    this.client.on(Events.MessageCreate, (m) => {
      void this.forward('create', m);
    });
    this.client.on(Events.MessageUpdate, (_old, m) => {
      void this.forward('update', m);
    });
    this.client.on(Events.MessageDelete, (m) => {
      void this.forwardDelete(m);
    });
    this.client.on(Events.Raw, (packet: unknown) => {
      void this.forwardReaction(packet);
    });
    this.client.on(Events.InteractionCreate, (i) => {
      void this.handleInteraction(i);
    });

    // discord.js reconnects on its own; these lines make a drop visible in
    // the Railway logs. Each starts with "Discord gateway" so one search
    // finds them all.
    this.client.on(Events.ShardDisconnect, (event, shardId) => {
      this.logger.warn(
        `Discord gateway shard ${shardId} disconnected (code ${event?.code ?? '?'})`,
      );
    });
    this.client.on(Events.ShardReconnecting, (shardId) => {
      this.logger.warn(`Discord gateway shard ${shardId} reconnecting`);
    });
    this.client.on(Events.ShardResume, (shardId, replayedEvents) => {
      this.logger.warn(
        `Discord gateway shard ${shardId} resumed (${replayedEvents} events replayed)`,
      );
    });
    this.client.on(Events.ShardError, (err, shardId) => {
      this.logger.error(
        `Discord gateway shard ${shardId} error: ${errText(err)}`,
      );
    });
    this.client.on(Events.Error, (err) => {
      this.logger.error(`Discord gateway error: ${errText(err)}`);
    });

    // A bad token or a disallowed intent rejects here. It must not stop the
    // whole app from booting: log it, drop the client, carry on without
    // Discord.
    try {
      await this.client.login(process.env.DISCORD_BOT_TOKEN);
    } catch (err) {
      this.logger.error(`Discord gateway login failed: ${errText(err)}`);
      const client = this.client;
      this.client = null;
      await client.destroy().catch(() => undefined);
    }
  }

  /** Register the /ask slash command for a guild (idempotent — Discord upserts
   *  by name). Gives community members a discoverable way to message the team;
   *  the question lands in the Schedura inbox as a DM conversation. */
  private async registerAskCommand(guildId: string): Promise<void> {
    try {
      await this.client?.application?.commands.create(
        {
          name: 'ask',
          description: 'Send a question or message to the team',
          options: [
            {
              type: ApplicationCommandOptionType.String,
              name: 'message',
              description: 'Your question or message',
              required: true,
            },
          ],
        },
        guildId,
      );
    } catch (err) {
      this.logger.warn(
        `Failed to register /ask in guild ${guildId}: ${String(err)}`,
      );
    }
  }

  /** Handle a /ask interaction: acknowledge within Discord's 3s window, then
   *  enqueue the question for the ingest processor to thread into the inbox. */
  private async handleInteraction(interaction: any): Promise<void> {
    try {
      if (
        !interaction.isChatInputCommand?.() ||
        interaction.commandName !== 'ask'
      ) {
        return;
      }
      const message: string = interaction.options.getString('message') ?? '';

      // Acknowledge privately so the member knows it was received.
      await interaction.reply({
        content:
          'Thanks! Your message has reached the team — they will reply to you here in a DM.',
        flags: MessageFlags.Ephemeral,
      });

      const user = interaction.user;
      await this.queue.add(
        'ask',
        {
          type: 'ask',
          message: {
            guild_id: interaction.guildId,
            interaction_id: interaction.id,
            text: message,
            author: {
              id: user.id,
              bot: Boolean(user.bot),
              username: user.username,
              global_name: user.globalName ?? null,
              avatar: user.avatar ?? null,
            },
          },
        },
        { removeOnComplete: true, removeOnFail: 50 },
      );
    } catch (err) {
      this.logger.error(`Failed to handle /ask interaction: ${String(err)}`);
    }
  }

  private async forward(type: 'create' | 'update', m: any): Promise<void> {
    try {
      const raw = this.toRaw(m);
      if (!this.shouldIngest(raw, this.botUserId, this.ingestChannelMessages))
        return;
      await this.queue.add(
        type,
        { type, message: raw },
        { removeOnComplete: true, removeOnFail: 50 },
      );
    } catch (err) {
      this.logger.error(`Failed to forward Discord ${type}: ${String(err)}`);
    }
  }

  private async forwardDelete(m: any): Promise<void> {
    try {
      // Delete events carry minimal data — forward id + channel for lookup.
      await this.queue.add(
        'delete',
        {
          type: 'delete',
          message: {
            id: m.id,
            channel_id: m.channelId,
            guild_id: m.guildId ?? undefined,
          },
        },
        { removeOnComplete: true, removeOnFail: 50 },
      );
    } catch (err) {
      this.logger.error(`Failed to forward Discord delete: ${String(err)}`);
    }
  }

  /** A reaction add / remove, for any message: the ingest changes only the
   *  rows it holds. Public for tests. */
  async forwardReaction(packet: unknown): Promise<void> {
    try {
      const reaction = toRawReaction(packet, this.botUserId);
      if (!reaction) return;
      await this.queue.add(
        'reaction',
        { type: 'reaction', message: reaction },
        { removeOnComplete: true, removeOnFail: 50 },
      );
    } catch (err) {
      this.logger.error(`Failed to forward Discord reaction: ${String(err)}`);
    }
  }

  /** Normalize a discord.js Message. Public for tests; `botUserId` defaults
   *  to the id learned on ClientReady. */
  toRaw(m: any, botUserId: string = this.botUserId): RawDiscordMessage {
    const mentionUsers: any[] = m.mentions?.users
      ? [...m.mentions.users.values()]
      : [];
    const attachments: any[] = m.attachments ? [...m.attachments.values()] : [];
    const content: string = m.content ?? '';
    const channel = m.channel ?? null;
    const isThread =
      typeof channel?.isThread === 'function' && channel.isThread() === true;
    return {
      id: m.id,
      channel_id: m.channelId,
      guild_id: m.guildId ?? undefined,
      author: {
        id: m.author?.id ?? '',
        bot: Boolean(m.author?.bot),
        username: m.author?.username ?? '',
        global_name: m.author?.globalName ?? null,
        avatar: m.author?.avatar ?? null,
      },
      content,
      clean_content: cleanContentOf(m, content),
      channel_name: stringOrNull(channel?.name),
      guild_name: stringOrNull(m.guild?.name),
      parent_channel_id: isThread ? stringOrNull(channel.parentId) : null,
      mentions_bot:
        botUserId !== '' && mentionUsers.some((u) => u?.id === botUserId),
      edited_timestamp:
        typeof m.editedTimestamp === 'number'
          ? new Date(m.editedTimestamp).toISOString()
          : null,
      mentions: mentionUsers.map((u) => ({ id: u.id })),
      attachments: attachments.map((a) => ({
        id: a.id,
        url: a.url,
        filename: a.name,
        content_type: a.contentType ?? undefined,
        size: numberOrUndefined((a as { size?: unknown }).size),
      })),
      referenced_message_id: m.reference?.messageId ?? null,
      timestamp: (m.createdAt ?? new Date()).toISOString(),
    };
  }

  async onModuleDestroy(): Promise<void> {
    await this.client?.destroy();
  }
}

/** `message.cleanContent` resolves mentions against the cache; a member who
 *  left (or an odd partial) must not lose the message, so any failure falls
 *  back to the raw text. */
function cleanContentOf(m: any, content: string): string {
  try {
    const clean: unknown = m.cleanContent;
    return typeof clean === 'string' ? clean : content;
  } catch {
    return content;
  }
}

function stringOrNull(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function numberOrUndefined(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
