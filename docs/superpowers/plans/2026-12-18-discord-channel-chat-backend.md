# Discord channel chat (Part 5a, backend) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every message in the Discord channels a workspace chooses reaches its inbox, mentions read as `@Schedura` instead of `<@1517…>`, and a channel conversation is titled `#channel · Server`.

**Architecture:** The gateway forwards every guild message (when `DISCORD_INGEST_CHANNEL_MESSAGES=true`) with readable text (`message.cleanContent`), the channel and server names, the thread's parent channel id and a `mentions_bot` flag. It still never reads the DB. The ingest processor keeps a guild message for a workspace only when its channel (or a thread's parent) is in that row's `metadata.inboxChannelIds`, or it mentions the bot, or it is `/ask`. A new PATCH saves `inboxChannelIds`, accepting only text channels of that guild. Sync titles a Discord guild conversation from the stored names.

**Tech Stack:** NestJS, discord.js (installed; `Message#cleanContent`), Drizzle, Jest.

**Spec:** `docs/superpowers/specs/2026-12-17-inbox-live-tabs-mentions-design.md`, Part 5 → "Channels chosen for the inbox", and Part 4 → "Discord channel conversations" (moved here). Owner 2026-12-18: "channel ki sari chat ani chaiye", and the raw `<@id>` text must go ("ham inbox paid me de rhy hain").

## Global Constraints

- Branch `feat/discord-channel-chat` from `origin/main`, worktree `socialmedia-workspace-inbox`. Part 4's branch waits.
- No migration: `inboxChannelIds` lives in `social_media_channels.metadata` (jsonb). "The default for a new connection is empty: only DMs and mentions arrive, as today."
- "The gateway … still never reads the DB." "The fan-out to every workspace linked to the guild stays."
- "Going forward only … there is no API backfill." Old rows keep their raw text and title until their next message.
- PATCH guarded by `channels:manage`; it "accepts only channel ids from that guild".
- Tests written per task, run ONCE in Task 5. Owner action after deploy: `DISCORD_INGEST_CHANNEL_MESSAGES=true` on the one service with `DISCORD_GATEWAY_ENABLED=true` (prod has 2 Discord rows in 2 workspaces).

## Rulings made while planning

1. **`cleanContent` is stored as `text`**, the raw content is kept in `metadata.rawContent` for later (reactions, edits). Cost if wrong: none, both are kept.
2. **`update` events now update the text** of a stored message (cleanContent), since "edits do nothing" would show stale text once whole channels arrive. Deletes already work.
3. **The bot's own messages stay out** (unchanged), so our webhook/bot replies are not ingested twice.
4. **A message in a chosen channel by another bot** (not ours) is ingested like a person's.

## Review Focus

1. A thread message under a chosen channel — its `channel_id` is the thread; the parent id must decide.
2. A guild linked by two workspaces with different chosen channels — each gets only its own.
3. The PATCH with an id from another guild, a voice channel id, or a non-array body — 400, nothing saved.
4. `cleanContent` on a message whose mentioned user left the guild — must not throw; falls back to discord.js's own output.
5. The flag off (`DISCORD_INGEST_CHANNEL_MESSAGES` unset) — behaviour identical to today.

---

### Task 1: Gateway forwards readable text and names

**Files:** Modify `src/channels/services/discord-gateway.service.ts` (`RawDiscordMessage` L20-41, `toRaw`, `shouldIngest`, `forward`). Test `discord-gateway.service.spec.ts`.

**Interfaces — Produces:** `RawDiscordMessage` gains `clean_content: string`, `channel_name: string | null`, `guild_name: string | null`, `parent_channel_id: string | null` (thread parent), `mentions_bot: boolean`. `shouldIngest` unchanged in meaning (flag on → every guild message).

- [ ] **Failing tests:** `toRaw` of a fake message `{content:'<@1> hi', cleanContent:'@Schedura hi', channel:{name:'general', isThread:()=>false}, guild:{name:'Acme'}}` → `clean_content '@Schedura hi'`, names set, `parent_channel_id null`; a thread (`isThread:()=>true, parentId:'p1'`) → `parent_channel_id 'p1'`; `mentions_bot` true when `mentions` holds the bot id; a `cleanContent` getter that throws → `clean_content` = `content`.
- [ ] Implement; commit `feat(discord): forward readable text and channel names`.

### Task 2: The processor keeps only chosen channels

**Files:** Modify `src/inbox/processors/discord-ingest.processor.ts` (`process` / `ingestForChannel` L60-210). Create `src/inbox/processors/discord-inbox-filter.ts`. Tests `discord-inbox-filter.spec.ts`, `discord-ingest.processor.spec.ts`.

**Interfaces:**
- Produces: `keepsGuildMessage(row: { metadata: Record<string, unknown> | null }, msg: { channel_id: string; parent_channel_id?: string | null; mentions_bot?: boolean }, type: 'create' | 'update' | 'delete' | 'ask'): boolean` — true for `ask` and `delete`, for `mentions_bot`, or when `channel_id` or `parent_channel_id` is in `inboxChannelIds` (a string array; anything else counts as empty).
- Stored item: `text = msg.clean_content ?? msg.content`; `metadata = { guildId, channelName, guildName, rawContent }`.

- [ ] **Failing tests:** the filter table (chosen channel, thread under chosen, unchosen without mention → false, unchosen with mention → true, `metadata` null/garbage → only mentions); two rows of one guild with different `inboxChannelIds` → the processor ingests for one only (Review Focus 2); an old-shape job with no `mentions_bot` (queued before deploy) still ingests (treat as a mention, the only thing the old gateway forwarded); an `update` rewrites the stored text (ruling 2).
- [ ] Implement; commit `feat(discord): a channel reaches the inbox only when chosen`.

### Task 3: Save the chosen channels

**Files:** Modify `src/channels/channels.controller.ts` (beside `listDiscordChannels` L6181), `src/channels/services/discord.service.ts`. Create `src/channels/dto/discord-inbox-channels.dto.ts`. Tests controller spec, `discord.service.spec.ts`.

**Interfaces — Produces:**
- `PATCH /channels/workspaces/:workspaceId/discord/:channelId/inbox-channels`, body `{ channelIds: string[] }` (`@IsArray() @IsString({each:true}) @ArrayMaxSize(500)`), `@RequireCapability('channels:manage')`. Returns `{ channelIds: string[] }`.
- `GET …/discord/:channelId/channels` response gains `inboxChannelIds: string[]` beside `channels`.
- `DiscordService.saveInboxChannels(channelRowId: number, guildId: string, ids: string[]): Promise<string[]>` — 400 if any id is not a text channel of `listGuildChannels(guildId)`; dedupes; writes `metadata.inboxChannelIds` with `jsonb_set` (other metadata keys untouched).

- [ ] **Failing tests:** valid ids saved and returned; an id from another guild → 400 and nothing written; other metadata keys survive; GET returns the saved ids (empty array by default).
- [ ] Implement; commit `feat(discord): choose which channels reach the inbox`.

### Task 4: Channel conversations are titled by the channel

**Files:** Create `src/inbox/conversations/lib/discord-title.ts`; modify `conversation-sync.service.ts` (title), `conversation-detail.service.ts` + `dto/contract.ts` (`ConversationDetail.channelChat`). Tests `discord-title.spec.ts`, `conversation-sync.db.spec.ts`, `conversation-detail.db.spec.ts`.

**Interfaces — Produces:**
- `discordChannelTitle(x: { channelName: string | null; guildName: string | null; accountName: string | null }): string | null` → `'#general · Acme'`; `'#general'`; `'Acme'`; `null`. Server name falls back to the channel row's `account_name`.
- `ConversationDetail.channelChat: { channelName: string | null; serverName: string } | null` — set for a Discord conversation whose latest item has `metadata.guildId`.
- A Discord DM (no `guildId`) keeps the person's name as title; `participant_*` unchanged.

- [ ] **Failing tests:** the pure cases; sync titles a guild conversation `#general · Acme` from the latest item carrying names, falls back to `account_name`; a DM keeps `Asad`; detail sets `channelChat` only for guild conversations.
- [ ] Implement; commit `feat(inbox): a Discord channel conversation is titled by its channel`.

### Task 5: Gate (the one test run)

- [ ] tsc (no new errors in touched files), `npx jest src/inbox src/channels --maxWorkers=2`, DB specs `--runInBand` on `wa_templates_scratch`, eslint on touched files, `npm run build`.
- [ ] Fresh opus review, one fix pass RED→GREEN. PR to `Asad00713/social-media-backend`; merge when green (BE is backward compatible: the old FE ignores `channelChat` and `inboxChannelIds`).
- [ ] After deploy, owner sets `DISCORD_INGEST_CHANNEL_MESSAGES=true` on the gateway service and restarts it.
