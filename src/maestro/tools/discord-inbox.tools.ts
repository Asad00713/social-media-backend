import { z } from 'zod';
import { DISCORD_INBOX_CHANNELS_MAX } from '../../channels/dto/discord-inbox-channels.dto';
import { readInboxChannelIds } from '../../channels/services/discord.service';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { ToolFeature, ToolPolicy } from './tool-policy';
import { channelIdArg, type DiscordInboxDeps } from './channel-admin.shared';

const DISCORD: ToolFeature = { launch: 'discord' };

/** GET …/discord/:channelId/channels needs inbox:view. */
const LIST: ToolPolicy = {
  access: 'inbox:view',
  risk: 'R0',
  features: [DISCORD],
};

/** PATCH …/discord/:channelId/inbox-channels needs channels:manage; undone by another set. */
const SET: ToolPolicy = {
  access: 'channels:manage',
  risk: 'R1',
  features: [DISCORD],
};

type DiscordRow = Awaited<
  ReturnType<DiscordInboxDeps['channels']['getChannelById']>
>;

/**
 * The connected Discord server, from THIS workspace: the channelId given, or
 * the only one connected. Another workspace's id is "Channel not found".
 */
async function discordRow(
  d: DiscordInboxDeps,
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<DiscordRow> {
  if (args.channelId !== undefined) {
    const row = await d.channels.getChannelById(
      channelIdArg(args),
      ctx.workspaceId,
    );
    if (row.platform !== 'discord') {
      throw new Error('That channel is not a Discord server.');
    }
    return row;
  }
  const servers = (
    await d.channels.getWorkspaceChannels(ctx.workspaceId, {
      platform: 'discord',
    } as never)
  ).filter((c) => c.platform === 'discord');
  if (servers.length === 0) {
    throw new Error('No Discord server is connected to this workspace.');
  }
  if (servers.length > 1) {
    throw new Error(
      `Several Discord servers are connected: ${servers
        .map((s) => `${s.displayName} (channelId ${s.id})`)
        .join(', ')}. Say which one with channelId.`,
    );
  }
  return servers[0];
}

/** `discord_inbox_channels`: which text channels of a server feed the inbox. */
export function createDiscordInboxTools(
  d: DiscordInboxDeps,
): AgentToolDefinition[] {
  return [
    {
      name: 'discord_inbox_channels',
      description:
        "Which text channels of a connected Discord server send every message to the inbox. 'list' shows the server's text channels and which of them feed the inbox (none chosen = only DMs and mentions arrive). 'set' replaces the choice with channelIds (an empty list = only DMs and mentions). Give channelId (the Discord server's id from list_channels) when several servers are connected.",
      inputSchema: {
        action: z.enum(['list', 'set']),
        channelId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'The connected Discord server (its channel id in Schedura).',
          ),
        channelIds: z
          .array(z.string().max(32))
          .max(DISCORD_INBOX_CHANNELS_MAX)
          .optional()
          .describe(
            'set only: the Discord text channel ids that feed the inbox.',
          ),
      },
      policy: (args) => (args.action === 'list' ? LIST : SET),
      handler: async (args, ctx) => {
        const row = await discordRow(d, ctx, args);
        const text = await d.discord.listGuildChannels(row.platformAccountId);
        const nameOf = new Map(text.map((c) => [c.id, c.name]));

        if (args.action === 'list') {
          const chosen = new Set(readInboxChannelIds(row.metadata));
          return {
            kind: 'discord_inbox_channels' as const,
            ok: true,
            action: 'list',
            server: row.displayName,
            channelId: String(row.id),
            channels: text.map((c) => ({
              id: c.id,
              name: c.name,
              feedsInbox: chosen.has(c.id),
            })),
            onlyDmsAndMentions: chosen.size === 0,
          };
        }

        if (!Array.isArray(args.channelIds)) {
          throw new Error(
            'Give channelIds: the Discord text channel ids that should feed the inbox (an empty list for only DMs and mentions).',
          );
        }
        const ids = args.channelIds.filter(
          (v): v is string => typeof v === 'string',
        );
        // The service checks the ids against the server too (a 400 for one
        // of another server); this names them in words the model can relay.
        const unknown = ids.filter((id) => !nameOf.has(id));
        if (unknown.length > 0) {
          throw new Error(
            `Not a text channel of ${row.displayName}: ${unknown.join(', ')}. Nothing was changed.`,
          );
        }
        const saved = await d.discord.saveInboxChannels(
          row.id,
          row.platformAccountId,
          ids,
        );
        return {
          kind: 'discord_inbox_channels' as const,
          ok: true,
          action: 'set',
          server: row.displayName,
          channelId: String(row.id),
          feedsInbox: saved.map((id) => ({ id, name: nameOf.get(id) ?? id })),
          onlyDmsAndMentions: saved.length === 0,
        };
      },
    },
  ];
}
