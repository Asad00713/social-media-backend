# Inbox: live updates, three tabs, one conversation per mentioner, Discord channels

Date: 2026-12-17. Owner: Asad. Repos: backend `socialmedia-workspace` (GitHub `Asad00713/social-media-backend`), frontend `socialmedia-frontend` (GitHub `muhammadrehmanyousaf/schedura-frontend`).

## Why

The owner tested Discord on prod (2026-12-16) and found four problems:

1. **Inbound messages arrive late, and the open chat does not show them until a reload.** The sidebar row updates; the open thread does not.
2. **Conversations bounce between tabs.** A new message moves a conversation from Done to To reply, and replying moves it back to Done. In a busy chat this never settles. The owner does not want any status that the app changes on its own.
3. **Mentions are one conversation per mention.** One person who mentions the account six times gives six rows. This is true on every network (the screenshot is Threads), not only Discord. The owner wants one conversation per person.
4. **The row looks wrong for Discord.** It has no Discord logo, its "Message" line has a mail icon, and the hover buttons (✓, clock, assign, ⋯) have no labels.

## What we found

- **The realtime events never reach the browser.**
  - Discord, Telegram, Slack and WhatsApp messages are ingested by BullMQ processors on the **worker** service (`ROLE=worker`; `QueueRoleGate` pauses them on web).
  - The processors emit `inbox.conversation.upserted` and `inbox.timeline.appended` through `AnalyticsEventEmitter`, then `AnalyticsEventsGateway.emitToWorkspace`, then `this.server.to(room).emit`.
  - That socket.io server is in-process. There is no Redis adapter, so an emit on the worker goes nowhere: browsers connect to the **web** service (`api.schedura.ai`).
  - The sidebar only catches up when the list query refetches, which happens on remount or after `staleTime` (60s) on navigation. The open detail query has no refetch, so it stays stale until a reload. This explains "late" and "card updates, chat doesn't".
- **Secondary gap.** In `inbox.service.ts` `syncAfterIngest`, the guard `if (isInsert && conversationId)` means `timeline.appended` is only sent when the first sync succeeds. The resync path (`conversation-resync.service.ts`) re-sends `upserted` but never `timeline.appended`.
- **Discord has no webhook for messages.** Discord delivers chat messages only over the Gateway websocket. The HTTP Interactions endpoint is for slash commands and buttons only. Our `DiscordGatewayService` is Gateway-only.
  - It starts only when `DISCORD_GATEWAY_ENABLED === 'true'` and ignores `ROLE`. It must run on exactly one process: Discord drops a second IDENTIFY.
  - It logs "Discord gateway ready" and nothing on disconnect, reconnect or error.
  - `client.login()` has no try/catch, so a bad token or a disallowed intent can stop the app from starting.
  - The `discord-ingest` queue runs at BullMQ's default concurrency of 1, and attachments are re-uploaded to R2 one at a time before the row is written.
- **Status model.** Statuses are `to_reply | later | done` (`src/inbox/conversations/lib/lifecycle.ts`).
  - A new inbound reopens `done` to `to_reply`.
  - A reply made on the platform itself auto-marks done.
  - A teammate reply marks done when `markDoneOnReply` is set, which it is by default.
  - The frontend tabs are To reply / Later / Done / Scheduled (`inbox-topbar.tsx`).
- **Mention key.** `inbox_items.thread_key` is a STORED GENERATED column (migration 0046), mirrored by `deriveThreadKey` in `src/inbox/conversations/lib/thread-key.ts`.
  - A mention is keyed `channel_id:mention:COALESCE(metadata->>'mentionRoot', platform_item_id)`, so each mention is its own conversation.
  - `inbox_conversations` rows are keyed by `(workspace_id, thread_key)`.
- **Discord DMs and channel mentions** are stored as `type: 'dm'` with `conversation_id = Discord channel id`. That is already one conversation per Discord channel or thread, not per mention. The row title is the latest inbound author's name, so it changes with each speaker.

## Goals

- A new message shows in the open chat and the list within about 2 seconds of the platform delivering it, on every queue-ingested network.
- The Inbox has three tabs: **All | Later | Scheduled**. "Done" is gone everywhere. Nothing moves a conversation between tabs on its own, except Later returning to All when its time or its "until they reply" condition comes.
- All mentions from one person on one connected account are one conversation. Each mention still gets its own reply.
- Discord rows show the Discord logo, a chat icon for messages, and the channel as the title.
- Every hover action in a row has a tooltip.
- A Discord user chooses which server channels reach the inbox, and DMs never reach another customer's workspace.

## Non-goals

- No Discord features beyond Part 5 (no slash-command HTTP endpoint, no thread create events, no composer support).
- Mentions are not grouped across networks or across connected accounts.
- No change to comment threads (comments on our posts keep their per-post conversation).
- Scheduled stays as it is.

## Anti-goals

- A fix that only works for Discord. The realtime bridge must serve every platform.
- Losing history. The migration must keep every item and every note, assignee and label.
- A second Gateway connection. `DISCORD_GATEWAY_ENABLED` stays on exactly one process.

## Approaches considered

**Realtime**
1. **socket.io Redis adapter on every process (chosen).** Install `@socket.io/redis-adapter` in a custom Nest `IoAdapter` that wraps the existing `ioredis` connection and `REDIS_URL`. Then `server.to(room).emit` on the worker is published to Redis and delivered by the web process. This is the documented socket.io way to run more than one server. It costs one new dependency and two Redis connections (pub and sub) per process.
2. Use `@socket.io/redis-emitter` on the worker and the adapter only on web. That has the same effect with more moving parts, so it was rejected.
3. Poll the open detail from the frontend. That hides the problem, adds load and is never "live", so it was rejected.

**Tabs**
1. **Three tabs, no Done (chosen by the owner).** Statuses become `open | later`. Existing `done` and `to_reply` rows become `open`.
2. Keep Done as a manual-only status (rejected by the owner: "Done b na rhy").

**Mentions**
1. **One conversation per mentioner per connected account (chosen).** The key becomes `channel_id:mention:<mention author's platform id>`. The thread holds every mention as its own card with its own Reply. This matches Sprout Social's per-person history. Agorapulse and Hootsuite keep mentions separate, but for a small team six rows from one person is noise.
2. Keep one row per mention and add a "history with this person" side panel (rejected: it does not reduce the rows, which is the complaint).

## Design

### Part 1: Realtime bridge and Discord Gateway hardening (backend)

- **Redis adapter.**
  - Add `@socket.io/redis-adapter` and a `RedisIoAdapter` (`src/realtime/redis-io.adapter.ts`) applied in `main.ts` with `app.useWebSocketAdapter(...)` for every role.
  - It uses two `ioredis` clients, pub and the sub `duplicate()`, built from `REDIS_URL`, the same URL BullMQ uses.
  - If Redis is unreachable at boot, log loudly and fall back to the in-process adapter. Realtime then degrades to today's behaviour, but the app still starts.
- **Missing `timeline.appended`.** The resync path that recovers a failed first sync must also send `inbox.timeline.appended` with a null entry. The frontend already invalidates the open detail on an entry-less append.
- **Frontend backstop.** On `inbox.conversation.upserted`, if `row.id` is the open conversation (`?c=`) and its `lastMessageAt` moved past the cached detail's, invalidate that detail. This covers any future missed append.
- **Discord Gateway.**
  - Wrap `client.login()` in try/catch and log the reason. A bad token must not stop the app.
  - Log `shardDisconnect`, `shardReconnecting`, `shardResume` and `error`. Every log line is prefixed `Discord gateway`, so it is easy to find in Railway logs.
  - Set `discord-ingest` concurrency to 5. The owner checks that `DISCORD_GATEWAY_ENABLED=true` is on exactly one service.
- **Tests.**
  - The adapter is applied for every role.
  - The resync path emits `timeline.appended`.
  - Gateway login failure is caught.
  - A worker-side emit reaches a web-side socket, as an integration test with two socket.io servers on one Redis if CI has Redis, otherwise unit-level with a mocked adapter.

### Part 2: Row icons and tooltips (frontend)

- `PlatformIcon` (`src/features/composer/components/platform-icon`) draws Discord (and Slack, if it is missing too) using the existing `DiscordLogo` from `features/onboarding/components/platform-logos`.
- The row meta for `kind: 'dm'` uses a chat-bubble Hugeicons glyph instead of `Mail01Icon`. Pick the glyph from `docs/design/icon-map.md` if listed, otherwise `BubbleChatIcon`.
- Every row hover action and the thread header actions get a shadcn `Tooltip`: "Snooze (Later)", "Assign", "More actions". The ✓ action is removed in Part 3.

### Part 3: Three tabs (backend and frontend)

- **Backend.**
  - The status set becomes `open | later`. A migration (next free number; 0111 at the time of writing) sets `status = 'open'` where it was `to_reply` or `done`.
  - Drop or retain the `done_*` columns without reading them. Retaining them, unread, is the safer choice.
  - `lifecycle.ts` keeps Later (with its until-time and until-reply rules, which return a conversation to `open`) and removes every Done rule.
  - Remove the `markDone` intent from send and `markDoneOnReply` from user settings, and stop reading them.
  - Counts return `all` and `later`. Maestro tools, notifications and anything else that reads `done` or `to_reply` must be updated. A grep found about 35 `'done'` uses in `src/inbox`.
- **Frontend.**
  - Tabs: **All | Later | Scheduled**.
  - All lists every non-snoozed, non-archived conversation, newest activity first, with the unread dot as today.
  - Remove the ✓ hover action, the Done toast and its Undo, "and mark done" in the send menu, and the "Mark as done when I reply" setting.
  - The footer count reads "N conversations".
  - **Unread bubble and counts (owner, 2026-12-17: "like WhatsApp").** Each row keeps today's `unreadCount` bubble (a number on DMs, a dot on comments and mentions). Opening the conversation clears it, as today (`auto-read.ts`). Replying does not need to clear it, because opening already did.
  - The sidebar Inbox badge and Home's "replies waiting" become the number of conversations with `unreadCount > 0`, and Home's copy becomes "N unread". The "caught up" empty state shows when that number is 0. Home's inbox preview lists the latest conversations.
  - Counts return `unread` next to `all` and `later` for this.
  - Old links with `?view=to_reply` or `?view=done` open All.
- **Unchanged:** archive (delete from inbox), Later, assign and Scheduled.

### Part 4: One conversation per mentioner (backend and frontend)

- **Key (my call, from the builder check).** Threads mentions carry no author id: `author_platform_id` is NULL, and only `authorHandle` and `authorDisplayName` are stored. So the mentioner is identified by the **lower-cased handle**.
  - The key becomes `channel_id::text || ':mention:' || COALESCE('@' || lower(metadata->>'mentionAuthor'), '@' || lower(<handle column/field>), 'item:' || COALESCE(metadata->>'mentionRoot', platform_item_id))`.
  - The last fallback keeps today's per-mention key, so a mention with no handle is never dropped. A NULL inside `||` must never make the whole key NULL.
  - Mirror the same logic in `deriveThreadKey`.
  - A handle that changes starts a new conversation. That is accepted.
  - Our replies are authored by us, so the send path writes `metadata.mentionAuthor` = the mention's handle, next to the existing `mentionRoot`.
- **Rekey (my call).** When one mention in a per-person conversation moves to another key (the R3 path in `inbox.service.ts` and `ConversationSyncService.rekey`, for example a mention that turns out to be a comment), only that item moves.
  - The conversation's notes, scheduled replies and assignee stay unless the conversation is left with no items. In that case they move as they do today.
- **Migration.**
  1. Backfill `metadata.mentionAuthor` on our existing mention replies from the row their `mentionRoot` points at.
  2. Replace the generated column expression. That means dropping and re-adding the generated column and its index: check the size of `inbox_items` on prod first and run with a lock timeout.
  3. Merge `inbox_conversations` rows that now share a key. Keep the most recent row's id. Combine labels and notes, keep the latest assignee, set status `open` unless every merged row was `later` (then keep the latest `laterUntil`), and re-point anything that references the dropped conversation ids (notes, assignments, scheduled messages, notifications). Hand-written, idempotent, never `db:push`.
- **Thread view.**
  - A mention conversation's timeline shows each mention as its own card (the post text and link, and our replies under it), oldest first.
  - Each card has its own Reply, which targets that mention's platform item. The composer at the bottom replies to the newest mention, and the cards make this clear.
  - The row title is the mentioner's name. The row line shows the newest mention and a count ("6 mentions").
- **Discord channel conversations** (`type: 'dm'` keyed by Discord channel id): the title becomes `#channel-name · Server`, and each message shows its author's name. Discord DMs keep the person's name.
  - Going forward only (my call). The ingest processor stores `metadata.channelName` and `metadata.guildName` from the gateway cache.
  - Existing conversations show the new title from their next message; there is no API backfill. Until then the server name comes from the connected channel's `accountName`.
- **Tests.** The SQL expression and `deriveThreadKey` agree on every case. The migration merge is idempotent and loses nothing. Replying to an older mention targets that mention.

### Part 5: Discord channels, the DM routing fix and permissions (backend and frontend)

Found while testing on 2026-12-17: messages in `#general` and `#maestro-channel` without an `@Schedura` mention never reached the inbox. `shouldIngest` (`discord-gateway.service.ts`) keeps only DMs and bot mentions unless `DISCORD_INGEST_CHANNEL_MESSAGES=true`. The owner has turned on **Message Content Intent** in the Developer Portal. Discord reviews it only at 10,000 users.

- **DM routing fix (privacy, first in this part).** `resolveChannels()` in `discord-ingest.processor.ts` sends every DM with no guild to the most recently connected Discord row of **any** workspace, so one customer's DMs can land in another customer's inbox.
  - Fix: a DM goes to every live Discord row whose guild has the author as a member (`GET /guilds/{guild}/members/{user}` with the bot token; a 404 means not a member). If there is none, drop the DM and log it.
  - Cache the membership answer per (guild, user) for about 10 minutes, so a busy DM does not call Discord on every message.
  - Replies from the inbox still use the DM channel id, so sending does not change.
- **Channels chosen for the inbox.**
  - Store the chosen Discord text-channel ids on the connected row (`social_media_channels.metadata.inboxChannelIds: string[]`). The default for a new connection is empty: only DMs and mentions arrive, as today.
  - The gateway forwards every guild message when `DISCORD_INGEST_CHANNEL_MESSAGES=true`. It still never reads the DB. The ingest processor keeps a guild message for a workspace only if its channel (or a thread's parent channel) is in that row's `inboxChannelIds`, or the message mentions the bot. The fan-out to every workspace linked to the guild stays.
  - Owner action: set `DISCORD_INGEST_CHANNEL_MESSAGES=true` on the one service that has `DISCORD_GATEWAY_ENABLED=true`. Until this part ships, that makes **every** channel of every connected server arrive.
- **"Manage channels" dialog (frontend).**
  - Lives on the Channels page: the Discord row's menu gets **Manage channels**.
  - It lists the server's text channels (existing `GET .../discord/:channelId/channels`). Each has a **Show in Inbox** switch, saved through a new `PATCH .../discord/:channelId/inbox-channels` (`channels:manage`).
  - It has a **Create channel** button (existing `POST .../channels/create`).
  - It opens on its own right after a successful Discord connect, so the user chooses channels then.
  - It replaces the unused `DiscordBrowserDialog`, and that dialog's "post to channel" goes away. Posting stays in Campaigns and Maestro.
- **Who a reply is from (owner, 2026-12-17: "jo jo ho skta hai wo sab chahiye").**
  - **Channel and thread replies** go through a channel webhook that the bot creates once per channel and stores in `metadata.webhooks[channelId]`. Each message carries the teammate's Schedura name and avatar (`username`, `avatar_url`, and `thread_id` for threads). If the webhook is missing or was deleted, the bot recreates it once, then falls back to a normal bot message with a "**Name:**" prefix.
  - **DMs** cannot use webhooks, and a server nickname does not show in a DM. They stay from the shared bot, and every DM reply starts with "**Name (Workspace):**".
  - **Per-server bot identity.** The Manage channels dialog sets the bot's nickname (and, if Discord accepts it, its per-server avatar) through `PATCH /guilds/{id}/members/@me`. Test the avatar on a real server first. If Discord refuses it, ship the nickname only and say so.
- **Explain how it works, in the product (owner, 2026-12-17).** The Discord connect step and the Discord channel's details (and the Manage channels dialog) say plainly:
  - What reaches the inbox: DMs to the bot, `@Schedura` mentions, `/ask`, and every message in the channels marked Show in Inbox.
  - What can never reach it: messages to a person's own Discord account, and servers the bot is not in.
  - Who a reply is from: in a channel, the teammate's name and photo; in a DM, the bot, with "Name (Workspace):" first.
  - The bot's per-server name and photo, and where to change them.
  - The permissions the bot needs, and why each one.
  - Copy follows the product's writing rules: short, plain, from the user's side. It is not a wall of text: a few lines with a "How Discord works" disclosure.
- **The rest of "everything Discord allows" (my call; confirm the list when Part 5 is planned).**
  - Threads under a chosen channel arrive, and replies go back into the thread.
  - Discord edits and deletes show in the inbox. `update` currently does nothing to the text.
  - Images and files go both ways. Inbound already works; outbound is added for the inbox composer.
  - React to a message with an emoji from the inbox.
  - Discord shows "Schedura is typing…" while a teammate types a reply.
  - A permission health check: the row shows **Fix permissions**, with a re-invite link, when the bot lacks a permission it needs.
  - Disconnecting can also remove the bot from the server.
  - **Later, as a separate effort:** "bring your own bot". The customer pastes their own bot token, so DMs carry their brand name too.
- **Invite permissions.** `oauth.service.ts` changes `permissions` from `101392` to `275482004560`. That is View Channels, Manage Channels, Send Messages, Send Messages in Threads, Embed Links, Attach Files, Read Message History, Manage Webhooks, Change Nickname and Add Reactions. The owner checked `275482004496` (all but Add Reactions) in the portal calculator. Servers that are already connected keep their old role until they are reconnected or an admin adds the new permissions, and the health check above tells them.
- **Not in scope:** the post composer. It leaves out conversation channels on purpose (owner).
- **Tests.**
  - A DM from a user who is in no connected guild is dropped.
  - A DM from a member of workspace A's guild reaches only A.
  - A channel message outside `inboxChannelIds` without a mention is dropped.
  - A message in a chosen channel arrives, and so does a thread under a chosen channel.
  - The PATCH accepts only channel ids from that guild.

## Order and delivery

Each part is its own branch and PR, merged backend first, then frontend. The order is 1, then the Part 5 DM routing fix (privacy), then 2, 3, 4 and the rest of 5. Parts 1 and 2 are small and can ship the same day. Part 4 carries the migration and needs a prod row-count check before it runs.

## Left to the builder

- The exact Hugeicons glyphs (following `docs/design/icon-map.md`) and the tooltip copy, which may be tightened.
- Whether to drop or keep the unused `done_*` columns (the default is keep).
- How the integration test for the Redis bridge runs in CI.
- Whether Slack also needs the `PlatformIcon` fix.
