import { z } from 'zod';
import {
  CHANNEL_RESTORE_WINDOW_MS,
  mustDeleteOnDisconnect,
} from '../../channels/lib/disconnect-policy';
import { purgeYoutubeData } from '../../channels/lib/youtube-data-purge';
import {
  CHANNEL_NICKNAME_MAX,
  isBillablePlatform,
  type SupportedPlatform,
} from '../../drizzle/schema/channels.schema';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { REFERENCE_USAGE_HINT, withReferences } from './references';
import type { ConfirmText, ToolPolicy } from './tool-policy';
import {
  channelIdArg,
  describeChannel,
  scheduledPosts,
  type ChannelAdminDeps,
} from './channel-admin.shared';

export const CHANNEL_MANAGE_ACTIONS = [
  'refresh',
  'rename',
  'pin_to_sidebar',
  'unpin_from_sidebar',
  'reorder',
  'pause',
  'resume',
  'disconnect',
  'restore',
  'delete_history',
  'purge_youtube_data',
] as const;

type Action = (typeof CHANNEL_MANAGE_ACTIONS)[number];

/** Refresh, nickname, sidebar pin, order: the REST routes need channels:manage. */
const MANAGE: ToolPolicy = { access: 'channels:manage', risk: 'R1' };

const RESTORE_MINUTES = Math.round(CHANNEL_RESTORE_WINDOW_MS / 60_000);

/** Control characters, refused in a nickname as UpdateChannelSettingsDto does. */
const CONTROL = /\p{Cc}/u;

type Channel = Awaited<
  ReturnType<ChannelAdminDeps['channels']['getChannelById']>
>;

/** The channel from the database, in THIS workspace — or "Channel not found". */
async function loadChannel(
  d: ChannelAdminDeps,
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<Channel> {
  return d.channels.getChannelById(channelIdArg(args), ctx.workspaceId);
}

function isDisconnected(ch: Channel): boolean {
  return ch.connectionStatus === 'disconnected';
}

function refuseDisconnected(ch: Channel): void {
  if (isDisconnected(ch)) {
    throw new Error(
      `${describeChannel(ch)} is disconnected. Reconnect it first (connect_channel).`,
    );
  }
}

/**
 * The card for each outward or hard-to-undo action, named from the database
 * and saying what will happen to the team's scheduled posts. A throw refuses
 * before any card: another workspace's id, or an action that cannot apply.
 */
async function cardFor(
  d: ChannelAdminDeps,
  action: Action,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ConfirmText> {
  const ch = await loadChannel(d, ctx, args);
  const name = describeChannel(ch);
  const held = () => d.pauses.countScheduled(ctx.workspaceId, ch.id);

  switch (action) {
    case 'pause': {
      refuseDisconnected(ch);
      const n = await held();
      return {
        summary: `Pause ${name}? Nothing publishes to it until it is resumed: its ${scheduledPosts(n)} wait, for the whole team.`,
        yesLabel: 'Yes, pause',
      };
    }
    case 'resume': {
      refuseDisconnected(ch);
      const n = await held();
      return {
        summary: `Resume ${name}? Its ${scheduledPosts(n)} go out as scheduled, and any whose time passed during the pause go out now.`,
        yesLabel: 'Yes, resume',
      };
    }
    case 'disconnect': {
      if (isDisconnected(ch)) {
        throw new Error(
          `${name} is already disconnected. To remove it with its history, use delete_history.`,
        );
      }
      const platform = ch.platform as SupportedPlatform;
      if (!isBillablePlatform(platform)) {
        return {
          summary: `Disconnect ${name}? It is removed at once and this cannot be undone.`,
          yesLabel: 'Yes, disconnect',
        };
      }
      const n = await held();
      const history = mustDeleteOnDisconnect(platform)
        ? 'After that its history is deleted, as the platform requires.'
        : 'After that its sign-in is removed; its post history is kept.';
      return {
        summary: `Disconnect ${name}? Scheduled posts on this channel stop publishing (${scheduledPosts(n)} held). You can undo it for ${RESTORE_MINUTES} minutes. ${history}`,
        yesLabel: 'Yes, disconnect',
      };
    }
    case 'restore':
      if (!isDisconnected(ch)) {
        throw new Error(
          `${name} is not disconnected: there is nothing to undo.`,
        );
      }
      return {
        summary: `Undo the disconnect of ${name}? It takes back one of your plan's channel slots, and its held posts are released (any that came due meanwhile go out now).`,
        yesLabel: 'Yes, restore',
      };
    case 'delete_history':
      return {
        summary: `Delete ${name} with all its history now? Its post history, analytics and unpublished posts are removed. This cannot be undone.`,
        yesLabel: 'Yes, delete',
      };
    case 'purge_youtube_data':
      if (ch.platform !== 'youtube') {
        throw new Error(`${name} is not a YouTube channel.`);
      }
      return {
        summary: `Delete all YouTube data for ${name}? Its inbox comments, metrics and channel snapshots are deleted and the channel is deactivated: reconnect it to use it again. This cannot be undone.`,
        yesLabel: 'Yes, delete YouTube data',
      };
    default:
      throw new Error(`Unknown action "${action}".`);
  }
}

/** The nickname to save: null clears it; checked as the settings DTO does. */
function nicknameArg(args: Record<string, unknown>): string | null {
  const raw = args.nickname;
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new Error(
      'Give the new nickname, or an empty one to go back to the account name.',
    );
  }
  const nickname = raw.trim();
  if (!nickname) return null;
  if (nickname.length > CHANNEL_NICKNAME_MAX) {
    throw new Error(
      `A nickname can be at most ${CHANNEL_NICKNAME_MAX} characters.`,
    );
  }
  if (CONTROL.test(nickname)) {
    throw new Error('A nickname cannot contain control characters.');
  }
  return nickname;
}

/** Every id must be a channel of this workspace; nothing is reordered otherwise. */
async function reorderArg(
  d: ChannelAdminDeps,
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<number[]> {
  const raw = args.channelIds;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('Give channelIds: the channel ids in their new order.');
  }
  const ids = raw.map((v) =>
    typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : NaN,
  );
  if (ids.some((id) => Number.isNaN(id))) {
    throw new Error('channelIds must be channel ids (whole numbers).');
  }
  if (new Set(ids).size !== ids.length) {
    throw new Error('channelIds lists a channel twice.');
  }
  const own = new Set(
    (await d.channels.getWorkspaceChannels(ctx.workspaceId)).map((c) => c.id),
  );
  const foreign = ids.filter((id) => !own.has(id));
  if (foreign.length > 0) {
    throw new Error(
      `Not a channel of this workspace: ${foreign.join(', ')}. Nothing was reordered.`,
    );
  }
  return ids;
}

function channelRef(ch: Channel) {
  return {
    kind: 'channel' as const,
    id: String(ch.id),
    label: ch.displayName || ch.accountName,
    platform: ch.platform,
  };
}

/** `channel_manage`: everything the Channels page does to a connected channel. */
export function createChannelManageTools(
  d: ChannelAdminDeps,
): AgentToolDefinition[] {
  /** A card, released by the server; `alwaysConfirm` for the hard-to-undo ones. */
  const outward = (action: Action, alwaysConfirm: boolean): ToolPolicy => ({
    access: 'channels:connect',
    risk: 'R2',
    bridge: 'web-only',
    ...(alwaysConfirm ? { alwaysConfirm: true } : {}),
    confirm: (args, ctx) => cardFor(d, action, args, ctx),
  });
  // Pause and resume follow the user's confirm setting; the REST routes need
  // channels:connect because they stop (or restart) the whole team's posts.
  const POLICIES: Record<Action, ToolPolicy> = {
    refresh: MANAGE,
    rename: MANAGE,
    pin_to_sidebar: MANAGE,
    unpin_from_sidebar: MANAGE,
    reorder: MANAGE,
    pause: outward('pause', false),
    resume: outward('resume', false),
    disconnect: outward('disconnect', true),
    restore: outward('restore', true),
    delete_history: outward('delete_history', true),
    purge_youtube_data: outward('purge_youtube_data', true),
  };

  return [
    {
      name: 'channel_manage',
      description:
        "Manage a connected channel (channelId from list_channels). 'refresh' re-syncs its data (once an hour per channel). 'rename' sets the team's nickname for it (empty nickname = back to the account name). 'pin_to_sidebar' / 'unpin_from_sidebar' show it in everyone's sidebar or not. 'reorder' takes channelIds in their new order. 'pause' stops all publishing to it until 'resume'. 'disconnect' removes it (undo with 'restore' for a few minutes). 'delete_history' removes it with all its history, no undo. 'purge_youtube_data' deletes every piece of YouTube data held for a YouTube channel. pause and resume ask the user to confirm; disconnect, restore, delete_history and purge_youtube_data always ask, in the web app." +
        REFERENCE_USAGE_HINT,
      inputSchema: {
        action: z.enum(CHANNEL_MANAGE_ACTIONS),
        channelId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Every action but reorder: the channel id.'),
        nickname: z
          .string()
          .max(CHANNEL_NICKNAME_MAX)
          .optional()
          .describe('rename only: the new nickname; empty clears it.'),
        channelIds: z
          .array(z.number().int().positive())
          .max(500)
          .optional()
          .describe('reorder only: channel ids in their new order.'),
      },
      policy: (args) =>
        Object.hasOwn(POLICIES, String(args.action))
          ? POLICIES[args.action as Action]
          : POLICIES.delete_history,
      handler: async (args, ctx) => {
        const action = args.action as Action;
        const { workspaceId, userId } = ctx;

        if (action === 'reorder') {
          const ids = await reorderArg(d, ctx, args);
          await d.channels.reorderChannels(workspaceId, ids);
          return {
            kind: 'channel_manage' as const,
            ok: true,
            action,
            order: ids,
          };
        }

        const ch = await loadChannel(d, ctx, args);
        const base = { kind: 'channel_manage' as const, ok: true, action };
        const ref = [channelRef(ch)];
        switch (action) {
          case 'refresh': {
            const r = await d.analytics.requestManualRefresh(
              ch.id,
              workspaceId,
            );
            return withReferences(
              {
                ...base,
                ok: r.accepted,
                channelId: String(ch.id),
                accepted: r.accepted,
                ...(r.accepted ? {} : { reason: r.reason }),
                nextAllowedAt: r.nextAllowedAt,
                ...(r.message ? { message: r.message } : {}),
              },
              ref,
            );
          }
          case 'rename':
          case 'pin_to_sidebar':
          case 'unpin_from_sidebar': {
            const dto =
              action === 'rename'
                ? { nickname: nicknameArg(args) }
                : { showInSidebar: action === 'pin_to_sidebar' };
            const saved = await d.settings.update(workspaceId, ch.id, dto);
            return withReferences(
              {
                ...base,
                channelId: String(saved.id),
                displayName: saved.displayName,
                nickname: saved.nickname,
                showInSidebar: saved.showInSidebar,
              },
              [channelRef(saved)],
            );
          }
          case 'pause': {
            const r = await d.pauses.pause(workspaceId, ch.id, userId);
            return withReferences(
              {
                ...base,
                channelId: String(ch.id),
                pausedAt: r.pausedAt,
                heldPosts: r.heldCount,
              },
              ref,
            );
          }
          case 'resume': {
            const r = await d.pauses.resume(workspaceId, ch.id);
            return withReferences(
              {
                ...base,
                channelId: String(ch.id),
                resumedPosts: r.resumedCount,
              },
              ref,
            );
          }
          case 'disconnect':
          case 'delete_history': {
            const r = await d.disconnects.disconnect(
              workspaceId,
              ch.id,
              userId,
              {
                deleteHistory: action === 'delete_history',
              },
            );
            return {
              ...base,
              channelId: String(ch.id),
              channel: ch.displayName || ch.accountName,
              outcome: r.outcome,
              restoreUntil: r.restoreUntil,
              historyKept: r.historyKept,
              heldPosts: r.pausedCount,
            };
          }
          case 'restore': {
            const r = await d.disconnects.restore(workspaceId, ch.id);
            return withReferences(
              {
                ...base,
                channelId: String(ch.id),
                connectionStatus: r.connectionStatus,
                resumedPosts: r.resumedCount,
                overduePostsSentNow: r.overdueCount,
                missedPosts: r.missedCount,
                stillPausedPosts: r.stillPausedCount,
              },
              ref,
            );
          }
          case 'purge_youtube_data': {
            const r = await purgeYoutubeData(d, workspaceId, ch.id);
            return {
              ...base,
              channelId: String(ch.id),
              message: r.message,
              deleted: r.deleted,
            };
          }
          default:
            throw new Error(`Unknown action "${String(action)}".`);
        }
      },
    },
  ];
}
