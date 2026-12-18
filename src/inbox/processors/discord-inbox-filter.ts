/**
 * Which guild messages reach a workspace's inbox.
 *
 * The gateway forwards every guild message (with
 * `DISCORD_INGEST_CHANNEL_MESSAGES=true`) and never reads the DB, so the
 * choice is made here, once per connected row: a guild linked by two
 * workspaces can show different channels in each.
 */

type DiscordIngestType = 'create' | 'update' | 'delete' | 'ask';

/** The channel ids saved on the row (`metadata.inboxChannelIds`). Anything
 *  that is not an array of strings counts as no channel chosen. */
export function inboxChannelIdsOf(
  metadata: Record<string, unknown> | null | undefined,
): string[] {
  const ids = metadata?.inboxChannelIds;
  if (!Array.isArray(ids)) return [];
  return ids.filter((id): id is string => typeof id === 'string');
}

/**
 * True when a guild message belongs in this row's inbox:
 * - `/ask` and deletes always pass (a delete only touches a stored message);
 * - a message that mentions the bot passes. A job queued by the gateway
 *   before `mentions_bot` existed has no such field: that gateway forwarded
 *   only mentions, so a missing field counts as a mention;
 * - otherwise the message's channel, or a thread's parent channel, must be
 *   one of the row's chosen channels.
 */
export function keepsGuildMessage(
  row: { metadata: Record<string, unknown> | null },
  msg: {
    channel_id: string;
    parent_channel_id?: string | null;
    mentions_bot?: boolean;
  },
  type: DiscordIngestType,
): boolean {
  if (type === 'ask' || type === 'delete') return true;
  if (msg.mentions_bot !== false) return true;

  const chosen = inboxChannelIdsOf(row.metadata);
  if (chosen.length === 0) return false;
  if (chosen.includes(msg.channel_id)) return true;
  return !!msg.parent_channel_id && chosen.includes(msg.parent_channel_id);
}
