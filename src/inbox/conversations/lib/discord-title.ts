/**
 * A Discord conversation is keyed by the Discord channel (or thread) id, so a
 * guild channel holds many people: its title is the channel, not whoever
 * wrote last. A real DM (no guildId on its items) keeps the person's name.
 */

export interface DiscordTitleInput {
  /** The Discord channel name as the gateway saw it, without '#'. */
  channelName: string | null;
  /** The guild (server) name as the gateway saw it. */
  guildName: string | null;
  /** The connected channel row's account_name: the server name fallback. */
  accountName: string | null;
}

/** Facts a guild message stores in inbox_items.metadata (ingest processor). */
export interface DiscordGuildMeta {
  guildId: string;
  channelName: string | null;
  guildName: string | null;
}

const clean = (v: string | null | undefined): string | null => {
  const t = typeof v === 'string' ? v.trim() : '';
  return t.length > 0 ? t : null;
};

/** The server a guild conversation belongs to: guildName, else account_name. */
export function discordServerName(
  x: Pick<DiscordTitleInput, 'guildName' | 'accountName'>,
): string | null {
  return clean(x.guildName) ?? clean(x.accountName);
}

/**
 * `#general · Acme`, `#general`, `Acme` or null (nothing known). The server
 * name falls back to the channel row's account_name.
 */
export function discordChannelTitle(x: DiscordTitleInput): string | null {
  const name = clean(x.channelName);
  const channel = name ? `#${name.replace(/^#+/, '')}` : null;
  const server = discordServerName(x);
  if (channel && server) return `${channel} · ${server}`;
  return channel ?? server;
}

/**
 * The guild facts in one item's metadata, or null for a DM / an old item. A
 * `/ask` question carries the guildId it was asked in, but it is stored in the
 * asker's DM conversation: it never makes that DM a channel chat.
 */
export function discordGuildMetaOf(
  metadata: Record<string, unknown> | null | undefined,
): DiscordGuildMeta | null {
  const m = metadata ?? {};
  if (m.source === 'slash:ask') return null;
  const raw = m.guildId;
  // Snowflakes are strings; a number would still be an id (SQL ->> agrees).
  const guildId =
    typeof raw === 'string' ? raw : typeof raw === 'number' ? String(raw) : '';
  if (guildId.length === 0) return null;
  const str = (v: unknown) => (typeof v === 'string' ? clean(v) : null);
  return {
    guildId,
    channelName: str(m.channelName),
    guildName: str(m.guildName),
  };
}

/**
 * The guild facts of a thread, oldest-first items in: the latest guild item
 * that carries a name wins, else the latest guild item. null when no item has
 * a guildId (a real DM, or a conversation stored before names were kept).
 * Mirrors the `dg` subselect of ConversationSyncService.
 */
export function latestDiscordGuildMeta(
  items: ReadonlyArray<{ metadata: Record<string, unknown> | null }>,
): DiscordGuildMeta | null {
  let fallback: DiscordGuildMeta | null = null;
  for (let i = items.length - 1; i >= 0; i--) {
    const meta = discordGuildMetaOf(items[i].metadata);
    if (!meta) continue;
    if (meta.channelName || meta.guildName) return meta;
    fallback ??= meta;
  }
  return fallback;
}
