# Discord DM routing (Part 5, privacy slice) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A DM to the shared Schedura bot reaches only the workspaces whose connected Discord server the sender belongs to, never the most recently connected workspace of some other customer.

**Architecture:** `DiscordService.isGuildMember` asks Discord's REST API whether a user is in a guild, and caches the answer for 10 minutes. The ingest processor's guild-less path replaces "latest Discord row anywhere" with three steps:
1. Find the live Discord rows whose guild has the sender as a member.
2. Among those, prefer the rows whose inbox already holds this DM conversation.
3. If none is left, drop the DM and log it.

A guild-less delete has no author, so it goes only to the rows that already hold the DM conversation.

**Tech Stack:** NestJS 11, discord.js 14 `REST` + `Routes.guildMember` (`/guilds/{g}/members/{u}`), Drizzle, BullMQ, jest.

**Spec:** `docs/superpowers/specs/2026-12-17-inbox-live-tabs-mentions-design.md`, Part 5, "DM routing fix (privacy, first in this part)".

## Global Constraints

- Worktree `socialmedia-workspace-inbox`, branch `fix/discord-dm-routing` from `13de31f9`. Commit email `asadmanzoor135@gmail.com`; gh account `Asad00713`.
- Membership is read with the bot token through `GET /guilds/{guild}/members/{user}`. A 404 means "not a member". This single-member read does not need the privileged Server Members intent.
- Cache each (guild, user) answer for **10 minutes**, both "yes" and "no". Errors other than 404 are never cached, and they propagate so BullMQ retries the job (3 attempts, exponential).
- Cap the cache at 10,000 entries. When full, evict the oldest entry.
- The drop log line: `Discord DM from <authorId> in <dmChannelId> matches no connected server — dropped`.
- No migration. Nothing changes for guild messages, `/ask` or sending replies.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. jest runs with `--maxWorkers=2`.

## Review Focus

1. **A user in two customers' servers DMs the bot.** It goes to every workspace whose server they are in, unless one of them already holds this DM thread. In that case it goes only there. A shared bot cannot tell which customer a fresh DM is meant for. Covered: Task 2, `prefers the workspace that already holds this DM`.
2. **Discord answers 429 or 5xx while checking membership.** The job must retry, not drop the DM or deliver it everywhere. Covered: Task 1, `rethrows a non-404 error and caches nothing`; Task 2, `propagates a membership error`.
3. **A conversation that was already delivered to the wrong workspace before this fix.** The sender is not a member there, so the next DM must not go there. Covered: Task 2, `ignores a thread held by a workspace whose server the sender is not in`.
4. **A guild-less delete or update.**
   - A delete has no author. It is routed by existing thread only.
   - An update has an author. It follows the create rule.
   - Covered: Task 2, `routes a DM delete only to rows holding the thread`.
5. **Many connected servers.** The first DM from a user costs one REST call per live Discord row. The calls run in parallel and are cached for 10 minutes. This is acceptable while Discord is in tester mode. The reviewer checks that no row is queried twice for one message.

---

### Task 1: `DiscordService.isGuildMember` with a 10-minute cache

**Files:**
- Modify: `src/channels/services/discord.service.ts`
- Test: `src/channels/services/discord.service.spec.ts`

**Interfaces:**
- Produces:
  - `DiscordService.isGuildMember(guildId: string, userId: string, now?: number): Promise<boolean>`. `now` defaults to `Date.now()` and lets tests move the clock.
  - `export const GUILD_MEMBER_TTL_MS = 10 * 60_000`
  - `export const GUILD_MEMBER_CACHE_MAX = 10_000`

- [ ] **Step 1: Write the failing tests.** Stub the private `rest` with `{ get: jest.fn() }` through `(svc as unknown as { rest: unknown }).rest = …`.
  - `is true when Discord returns the member`: `get` resolves `{ user: { id: 'u1' } }`. Expect `true` and `get` called with `'/guilds/g1/members/u1'`.
  - `is false on a 404`: `get` rejects `Object.assign(new Error('Unknown Member'), { status: 404, code: 10007 })`. Expect `false`.
  - `caches yes and no for 10 minutes`: two calls at `now = 0` and `now = GUILD_MEMBER_TTL_MS - 1` call `get` once. A call at `now = GUILD_MEMBER_TTL_MS` calls it again.
  - `rethrows a non-404 error and caches nothing`: the first `get` rejects `{ status: 429 }`, then resolves. The first call rejects, and the second resolves `true` with `get` called twice.
  - `evicts the oldest entry past the cap`: fill `GUILD_MEMBER_CACHE_MAX + 1` distinct users. Then the first user calls `get` again and the last one does not.

- [ ] **Step 2: Run them to verify they fail**

Run: `npx jest src/channels/services/discord.service.spec.ts --maxWorkers=2`
Expected: FAIL with "isGuildMember is not a function".

- [ ] **Step 3: Implement.**
  - Use a `Map<string, { member: boolean; at: number }>` keyed `${guildId}:${userId}`, relying on its insertion order: on insert past the cap, delete `map.keys().next().value`.
  - Call `this.rest.get(Routes.guildMember(guildId, userId))`.
  - Treat `(err as { status?: number }).status === 404` as `false`.

- [ ] **Step 4: Run them to verify they pass**

Same command. Expected: PASS, and the existing avatar tests still pass.

- [ ] **Step 5: Commit**

```bash
git add src/channels/services/discord.service.ts src/channels/services/discord.service.spec.ts
git commit -m "feat(discord): ask Discord whether a user is in a guild, cached 10 minutes"
```

### Task 2: Route guild-less DMs by membership

**Files:**
- Create: `src/inbox/processors/discord-dm-routing.ts`. It holds the pure selection logic.
- Modify: `src/inbox/processors/discord-ingest.processor.ts`
  - `process()` passes the whole message to `resolveChannels`.
  - The `resolveChannels` guild-less branch (lines ~185-197) uses the new routing.
- Test: `src/inbox/processors/discord-dm-routing.spec.ts`, `src/inbox/processors/discord-ingest.processor.spec.ts`

**Interfaces:**
- Consumes: `DiscordService.isGuildMember` (Task 1).
- Produces:
  - `pickDmRows<R extends { id: number }>(members: R[], holdingThreadIds: ReadonlySet<number>): R[]`: the members that hold the thread when any do, otherwise all members.
  - `DiscordIngestProcessor.resolveChannels(msg: { guild_id?: string; channel_id?: string; author?: { id?: string } }, type: 'create' | 'update' | 'delete' | 'ask')`

- [ ] **Step 1: Write the failing tests.**
  - `discord-dm-routing.spec.ts`:
    - `prefers the workspace that already holds this DM`: members `[A(1), B(2)]` with holding `{2}` gives `[B]`.
    - `sends to every member server when none holds the DM yet`: holding `{}` gives `[A, B]`.
    - `ignores a thread held by a workspace whose server the sender is not in`: members `[A(1)]` with holding `{9}` gives `[A]`.
    - `returns nothing when the sender is in no connected server`: members `[]` gives `[]`.
  - `discord-ingest.processor.spec.ts`. Mock `../../drizzle/db` with jest's chain pattern (`select().from().where()` resolving a queued array, as in `inbox.service.ingest-sync.spec.ts`). Inject `discord = { isGuildMember: jest.fn(), avatarUrl: () => null }`, `inbox = { upsertDm: jest.fn(), softDeleteDmByPlatformItemId: jest.fn(() => Promise.resolve(true)) }`, and `queue = { add: jest.fn() }`.
    - `delivers a DM only to the workspace whose server has the sender`: live rows `[{id:1, workspaceId:'wA', platformAccountId:'gA'}, {id:2, workspaceId:'wB', platformAccountId:'gB'}]`. `isGuildMember` answers true only for `gB`, and no row holds the thread. Expect `upsertDm` called once, with `workspaceId: 'wB', channelId: 2`.
    - `drops a DM from a user in no connected server, and logs it`: every check is false. Expect `upsertDm` not called, and a warning containing `matches no connected server — dropped`.
    - `propagates a membership error`: `isGuildMember` rejects `{status: 503}`. Expect `process()` to reject and `upsertDm` not to be called.
    - `routes a DM delete only to rows holding the thread`: a delete `{id:'m1', channel_id:'dm1'}` with holding rows `[2]`. Expect `softDeleteDmByPlatformItemId` called once with `channelId: 2`, and `isGuildMember` not called.
  - The existing "delete that beats its create" tests keep their `resolveChannels` spy. The new signature does not affect a spy that only sets a resolved value.

- [ ] **Step 2: Run them to verify they fail**

Run: `npx jest src/inbox/processors --maxWorkers=2`
Expected: FAIL. `pickDmRows` is missing, and the processor delivers to the latest row.

- [ ] **Step 3: Implement.**
  - `pickDmRows` lives in `discord-dm-routing.ts`.
  - In the processor, the guild-less branch works like this:
    1. Load the live Discord rows: `platform = 'discord'` and `liveChannel()`.
    2. Load the ids among them that already hold the DM. Run one query on `inbox_items` (`platform = 'discord'`, `conversation_id = msg.channel_id`, `channel_id IN (rowIds)`), select distinct `channel_id`.
    3. A `delete` returns the rows in that set.
    4. Otherwise, check membership for each row in parallel with `Promise.all(rows.map(r => discord.isGuildMember(r.platformAccountId, authorId)))`.
    5. Return `pickDmRows(members, holding)`.
    6. If the result is empty and the type is not `delete`, log the drop line from Global Constraints.
  - A message with no author id is treated as a delete-style lookup.

- [ ] **Step 4: Run them to verify they pass**

Same command. Expected: PASS, including the existing processor tests.

- [ ] **Step 5: Commit**

```bash
git add src/inbox/processors/discord-dm-routing.ts src/inbox/processors/discord-dm-routing.spec.ts src/inbox/processors/discord-ingest.processor.ts src/inbox/processors/discord-ingest.processor.spec.ts
git commit -m "fix(discord): a DM reaches only the workspaces whose server has the sender"
```

### Task 3: Gates, review, PR

- [ ] **Step 1: Gates.** Run `npx jest src/channels src/inbox --maxWorkers=2`, `npx nest build`, and `npx eslint --rule 'prettier/prettier: off'` on the touched files.
Expected: all pass, with no lint findings beyond those already on `main` (the count compared against `main`).
- [ ] **Step 2: Final review** by a fresh reviewer, then **PR to main** with the privacy note. Merge when green, per the standing autonomy.
- [ ] **Step 3: Owner check after deploy.** From a test Discord account that is in Asad's server, DM the bot: it lands in Asad's workspace. From an account in no connected server, DM the bot: nothing lands, and Railway logs show the `dropped` line.
