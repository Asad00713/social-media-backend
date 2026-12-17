# Inbox realtime bridge (Part 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A message ingested on the worker shows in the browser's open chat and list within about 2 seconds, and the Discord Gateway can no longer crash boot or fail silently.

**Architecture:** A socket.io Redis adapter on every process turns `server.to(room).emit` on the worker into a Redis publish that the web process delivers. The resync processor emits the timeline event the first sync missed. The frontend refetches an open detail that an upsert shows is behind. The Discord Gateway gets a guarded login, shard logs and an ingest concurrency of 5.

**Tech Stack:** NestJS 11, socket.io 4.8, `@socket.io/redis-adapter` 8.3 (new), ioredis 5, BullMQ, discord.js 14, jest; React 19, TanStack Query 5, vitest.

**Spec:** `docs/superpowers/specs/2026-12-17-inbox-live-tabs-mentions-design.md`, Part 1.

## Global Constraints

- Backend worktree `socialmedia-workspace-inbox`, branch `feat/inbox-realtime-redis-bridge`; commit email `asadmanzoor135@gmail.com`; gh account `Asad00713`.
- Frontend work goes in a new worktree `socialmedia-frontend-inbox` on branch `feat/inbox-live-detail`, cut from `origin/main`. It uses the repo's local identity, `Muhammad Rehman Yousaf <168036951+muhammadrehmanyousaf@users.noreply.github.com>`, and gh account `muhammadrehmanyousaf`.
- `node_modules` in both worktrees are junctions. Never run a plain `npm install` in a worktree.
- New dependency: `@socket.io/redis-adapter@^8.3.0`, the only one. It depends on debug, notepack.io and uid2, and its peer is socket.io-adapter ^2.5.4.
- Redis settings come from `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` and `REDIS_TLS==='true'`, the same as `redis-client.provider.ts`. **Ruling:** the spec says `REDIS_URL`, but no code reads it.
- Every Discord Gateway log line starts with `Discord gateway`.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- jest runs with `--maxWorkers=2`. Run the test suites once, before push.
- Frontend files are CRLF: edit them keeping CRLF, and never run prettier on a whole file.

## Review Focus

1. **Redis down at boot.** The app must still start, log `Realtime Redis adapter unavailable`, and serve the in-process adapter. Covered: Task 1, `falls back when Redis does not connect`.
2. **Redis drops after boot.** ioredis reconnects on its own, so no code is needed. The reviewer checks that no `error` listener is missing, because an unhandled ioredis `error` event spams the logs. Covered: Task 1 attaches `error` listeners.
3. **A cached detail that is not open.** The backstop invalidates it, and that is harmless because TanStack only refetches mounted queries. Covered: Task 4, `ignores an upsert that is not newer`.
4. **Discord login that rejects late** (an invalid intent). Boot continues, the client is destroyed, and nothing reconnects. Covered: Task 3.
5. **Two ingest jobs for one thread at once** (concurrency 5). `syncThread` already takes a per-thread advisory lock (`lockOf`). The reviewer checks that nothing in `ingestForChannel` before `upsertDm` relies on job order.

---

### Task 1: Redis adapter on every process

**Files:**
- Create: `src/realtime/redis-io.adapter.ts`
- Create: `src/realtime/redis-io.adapter.spec.ts`
- Modify: `src/main.ts`, just before `app.listen` (line ~240)
- Modify: `package.json`, `package-lock.json`

**Interfaces:**
- Produces:
  - `class RedisIoAdapter extends IoAdapter` with:
    - `constructor(app: INestApplicationContext)`
    - `connectToRedis(options: RedisOptions, timeoutMs = 5000): Promise<boolean>`
    - `createIOServer(port: number, options?: ServerOptions): Server`
    - `dispose(): Promise<void>`
  - `redisOptionsFromEnv(env: NodeJS.ProcessEnv): RedisOptions`, exported from the same file.

- [ ] **Step 1: Add the dependency without touching the shared node_modules from the worktree.**

```bash
cd "../socialmedia-workspace-inbox" && npm install --package-lock-only @socket.io/redis-adapter@^8.3.0
cd "../socialmedia-workspace" && npm install --no-save @socket.io/redis-adapter@^8.3.0
```
Expected: the worktree's `package.json` lists `"@socket.io/redis-adapter": "^8.3.0"`, and `ls node_modules/@socket.io/redis-adapter` works from the worktree.

- [ ] **Step 2: Write the failing tests** in `src/realtime/redis-io.adapter.spec.ts`:
  - `redisOptionsFromEnv` maps env to options: `{REDIS_HOST:'h', REDIS_PORT:'6380', REDIS_PASSWORD:'p', REDIS_TLS:'true'}` gives `host 'h'`, `port 6380`, `password 'p'`, `tls {}`. Without `REDIS_TLS` it gives no `tls` key. Empty env gives `localhost` and `6379`.
  - `falls back when Redis does not connect`: `connectToRedis({host:'127.0.0.1', port:1, retryStrategy:() => null, lazyConnect:false}, 300)` resolves `false`. Then `createIOServer(0)` returns a server whose `of('/').adapter.constructor.name` is `'Adapter'`, the in-process one. Close the server afterwards.
  - `bridges two servers over Redis`: guarded by `const live = process.env.REDIS_TEST === '1' ? it : it.skip`.
    - Build two adapters on local Redis and two servers with `createIOServer(0)`.
    - Register `serverB.of('/realtime').on('ping', cb)`, call `serverA.of('/realtime').serverSideEmit('ping', 42)`, and expect `cb` to be called with `42` within 2s.
    - Dispose both adapters and close both servers.

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npx jest src/realtime/redis-io.adapter.spec.ts --maxWorkers=2`
Expected: FAIL with "Cannot find module './redis-io.adapter'".

- [ ] **Step 4: Implement `redis-io.adapter.ts`.**
  - Use the pattern from the Nest docs:
    - `connectToRedis` builds `pub = new Redis(options)` and `sub = pub.duplicate()`. Attach an `error` listener to each that logs at most once per 60s.
    - It awaits `ready` on both, racing a `timeoutMs` timer.
    - On success it stores `createAdapter(pub, sub)` and returns `true`.
    - On timeout or error it calls `closeRedisConnection` on both (`src/common/redis-connection-closer.ts`), logs `Realtime Redis adapter unavailable: <reason>; using in-process adapter`, and returns `false`.
  - `createIOServer` calls `super.createIOServer` and applies `server.adapter(ctor)` only when a constructor is stored.
  - `dispose` closes both clients with `closeRedisConnection`.

- [ ] **Step 5: Wire it in `main.ts`** before `app.listen`, for every role (no `servesHttp` check):

```ts
const ioAdapter = new RedisIoAdapter(app);
await ioAdapter.connectToRedis(redisOptionsFromEnv(process.env));
app.useWebSocketAdapter(ioAdapter);
```
Add a comment saying why: the worker's emits only reach browsers on web through Redis. With the adapter, `disconnectUser` and `removeUserFromWorkspace` now act on every instance too.

- [ ] **Step 6: Run the tests to verify they pass, including the live bridge**

Run: `REDIS_TEST=1 npx jest src/realtime/redis-io.adapter.spec.ts --maxWorkers=2` (local Redis must be running), then `npx nest build`.
Expected: every test in the file PASSES, the bridge test included (not skipped); build exits 0.

- [ ] **Step 7: Commit**

```bash
git add package.json package-lock.json src/realtime/redis-io.adapter.ts src/realtime/redis-io.adapter.spec.ts src/main.ts
git commit -m "feat(realtime): socket.io Redis adapter so worker emits reach browsers"
```

### Task 2: The resync path sends the missed timeline event

**Files:**
- Modify: `src/inbox/conversations/services/conversation-resync.service.ts` (`ConversationResyncProcessor`, line ~212)
- Test: `src/inbox/conversations/services/conversation-resync.service.spec.ts`

**Interfaces:**
- Consumes: `InboxRealtimeService.timelineAppended(workspaceId: string, conversationId: string, entry: TimelineEntry | null, commentId: string | null): void`. It is already provided in the inbox conversations module, and `ConversationSyncService` injects it.

- [ ] **Step 1: Write the failing tests** in the processor's `describe`:
  - `emits an entry-less timeline append after a successful thread resync`: `sync.syncThread` resolves `{conversationId:'c1'}`. Expect `realtime.timelineAppended` to be called with `('ws1','c1',null,null)`.
  - `does not emit when the resync removed or found no conversation`: `{conversationId:null}`. Expect it is not called.
  - `does not emit for a rekey job`.
  - `does not emit when the sync throws`: the throw is rethrown.

- [ ] **Step 2: Run them to verify they fail**

Run: `npx jest src/inbox/conversations/services/conversation-resync.service.spec.ts --maxWorkers=2`
Expected: FAIL on the first test (not called), or on a constructor arity error.

- [ ] **Step 3: Inject `InboxRealtimeService`** into `ConversationResyncProcessor`. In the `syncThread` branch, call `timelineAppended(d.workspaceId, result.conversationId, null, null)` when `result.conversationId !== null`.

- [ ] **Step 4: Run them to verify they pass**

Same command. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/inbox/conversations/services/conversation-resync.service.ts src/inbox/conversations/services/conversation-resync.service.spec.ts
git commit -m "fix(inbox): a resynced thread tells the open chat to refetch"
```

### Task 3: Discord Gateway hardening and ingest concurrency

**Files:**
- Modify: `src/channels/services/discord-gateway.service.ts` (`onModuleInit`)
- Modify: `src/inbox/processors/discord-ingest.processor.ts` (line 40 decorator)
- Test: `src/channels/services/discord-gateway.service.spec.ts`, `src/inbox/processors/discord-ingest.processor.spec.ts`

- [ ] **Step 1: Write the failing tests.**
  - Gateway spec: `jest.mock('discord.js', …)` keeps the real `Events`, `GatewayIntentBits`, `Partials` and others, and replaces `Client` with a fake that records `on` and `once` and has `login` and `destroy` as `jest.fn()`. Set `process.env.DISCORD_GATEWAY_ENABLED='true'` and restore it in `afterEach`.
    - `a failed login does not throw out of onModuleInit`: `login` rejects `new Error('An invalid token was provided.')`. `onModuleInit()` resolves. The logger's `error` is called with a string containing `Discord gateway login failed: An invalid token was provided.`. `destroy` is called once.
    - `logs shard lifecycle events`: after init, `on` has been registered for `Events.ShardDisconnect`, `Events.ShardReconnecting`, `Events.ShardResume`, `Events.ShardError` and `Events.Error`. Invoking the ShardDisconnect handler with `({code:4014}, 0)` logs a warning containing `Discord gateway shard 0 disconnected (code 4014)`.
  - Ingest spec: `runs up to 5 jobs at once`: `Reflect.getMetadata('bullmq:worker_metadata', DiscordIngestProcessor)` equals `{ concurrency: 5 }`.

- [ ] **Step 2: Run them to verify they fail**

Run: `npx jest src/channels/services/discord-gateway.service.spec.ts src/inbox/processors/discord-ingest.processor.spec.ts --maxWorkers=2`
Expected: FAIL. `onModuleInit` rejects, the handlers are missing, and the metadata is undefined.

- [ ] **Step 3: Implement.**
  - Wrap `login` in try/catch. On failure, log `Discord gateway login failed: <message>`, `await this.client.destroy()`, and set `this.client = null`.
  - Register warn logs for the shard events and error logs for `Events.ShardError` and `Events.Error`:
    - `Discord gateway shard <id> disconnected (code <code>)`
    - `Discord gateway shard <id> reconnecting`
    - `Discord gateway shard <id> resumed (<n> events replayed)`
  - Change the decorator to `@Processor(QUEUES.DISCORD_INGEST, { concurrency: 5 })`.

- [ ] **Step 4: Run them to verify they pass**

Same command. Expected: PASS, and the existing `shouldIngest` tests still pass.

- [ ] **Step 5: Commit**

```bash
git add src/channels/services/discord-gateway.service.ts src/channels/services/discord-gateway.service.spec.ts src/inbox/processors/discord-ingest.processor.ts src/inbox/processors/discord-ingest.processor.spec.ts
git commit -m "fix(discord): a bad login cannot stop boot; log shard drops; ingest 5 at once"
```

### Task 4 (frontend): Refetch an open chat that an upsert shows is behind

**Files:**
- Create: `src/features/inbox/lib/detail-staleness.ts`
- Create: `src/features/inbox/lib/detail-staleness.test.ts`
- Modify: `src/features/inbox/hooks/use-inbox-realtime.ts` (the `upserted` handler, line ~39)

**Interfaces:**
- Produces: `isDetailBehind(cached: ConversationDetail | undefined, row: ConversationRow): boolean`

- [ ] **Step 0: Create the worktree.**

```bash
cd "../socialmedia-frontend" && git fetch origin && git worktree add -b feat/inbox-live-detail ../socialmedia-frontend-inbox origin/main
cmd //c "mklink /J ..\\socialmedia-frontend-inbox\\node_modules node_modules"
```

- [ ] **Step 1: Write the failing tests** in `detail-staleness.test.ts`:
  - `undefined` cached gives `false`.
  - Cached `row.lastMessageAt '2026-12-17T10:00:00.000Z'` and row `'…10:00:05.000Z'` gives `true`.
  - The same timestamp gives `false`. An older row (an out-of-order event) gives `false`.
  - `ignores an upsert that is not newer`: a different `unreadCount` with an equal `lastMessageAt` gives `false`.

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run src/features/inbox/lib/detail-staleness.test.ts`
Expected: FAIL, the module is not found.

- [ ] **Step 3: Implement `isDetailBehind`.** Compare `Date.parse` of the two `lastMessageAt` values, and return `false` if either is NaN.
  - In the `upserted` handler, read `qc.getQueryData<ConversationDetail>(queryKeys.inbox.detail(workspaceId, ev.row.id))`. When `isDetailBehind`, call `void qc.invalidateQueries({ queryKey: thatKey })`.
  - **Ruling:** this covers any cached detail, not only the `?c=` one. TanStack refetches only mounted queries, so it is the same work and needs no URL read.

- [ ] **Step 4: Run them to verify they pass, then typecheck**

Run: `npx vitest run src/features/inbox/lib/detail-staleness.test.ts src/features/inbox/hooks && npx tsc -p tsconfig.app.json --noEmit`
Expected: PASS; tsc exits 0.

- [ ] **Step 5: Commit**

```bash
git add src/features/inbox/lib/detail-staleness.ts src/features/inbox/lib/detail-staleness.test.ts src/features/inbox/hooks/use-inbox-realtime.ts
git commit -m "fix(inbox): an open chat refetches when its row shows a newer message"
```

### Task 5: Gates, PRs and the live check

- [ ] **Step 1: Backend gates.** Run `npx jest src/realtime src/inbox/conversations src/channels/services/discord-gateway.service.spec.ts src/inbox/processors --maxWorkers=2`, `npx nest build`, and `npx eslint` on the touched files.
Expected: all pass. Lint errors that already existed are named in the PR, not fixed.
- [ ] **Step 2: Backend PR.** Push the branch and open a PR to `main`, with the new dependency called out. Merge when green, per the standing autonomy.
- [ ] **Step 3: Owner check after deploy.** Railway logs for both services should show no `Realtime Redis adapter unavailable`, and `Discord gateway ready` on exactly one. Send a Discord DM to the bot with the chat open: it appears without a reload.
- [ ] **Step 4: Frontend gates and PR.** Run the full `npx vitest run`, `npx tsc -p tsconfig.app.json --noEmit` and `npm run build`. Then PR and merge as Rehman.
