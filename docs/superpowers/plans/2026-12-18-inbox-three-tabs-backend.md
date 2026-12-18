# Inbox three tabs (backend) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Conversation statuses become `open | later`, Done is gone, and the API serves the views `all | later | scheduled` plus the counts `{ all, later, unread, scheduled, answeredToday }`.

**Architecture:**
- Migration 0111 converts `to_reply` and `done` rows to `open`.
- `lifecycle.ts` loses every Done rule. Later and its wake rules stay.
- The read side lists All as `status <> 'later'`. Any legacy value that an old process writes during the deploy window still lands in All.
- One compat layer keeps the frontend that is still live working until FE Part 3 ships. A follow-up removes it.

**Tech Stack:** NestJS, Drizzle (hand-written SQL migrations, boot migrator), Jest, class-validator.

**Spec:** `docs/superpowers/specs/2026-12-17-inbox-live-tabs-mentions-design.md`, Part 3. The frontend half is `socialmedia-frontend-inbox/docs/superpowers/plans/2026-12-18-inbox-three-tabs-frontend.md`.

**Branch:** `feat/inbox-open-status`, from `origin/main` `e0e84247`. Worktree: `socialmedia-workspace-inbox`.

## Global Constraints

- Statuses are `open | later`. Views are `all | later | scheduled`. Counts are `{ all, later, unread, scheduled, answeredToday }`.
- `unread` counts conversations with `status <> 'later' AND unread_count > 0 AND archived_at IS NULL`. Ruling: a snoozed conversation is not counted, because snoozing means "don't nag me". A Later-until-reply conversation returns to `open` when the person writes, so it is counted again.
- "Nothing moves a conversation between tabs on its own, except Later returning to All when its time or its 'until they reply' condition comes." No outbound, platform reply or inbound sets a status, apart from that wake rule.
- `inbox_items.status` (`unread | needs_reply | replied | done`) is the item-level status. It is **out of scope** and stays exactly as it is.
- The `done_by_user_id`, `done_at` and `done_via` columns and `inbox_user_settings.mark_done_on_reply` are **kept and no longer read or written**. This is the spec's safer default.
- Migration rules:
  - Hand-written and idempotent, in one transaction, with `SET LOCAL lock_timeout = '10s'` first.
  - No `CONCURRENTLY`. Never edit a migration after it has been applied.
  - Never `db:push`. 0030 never runs.
  - The number is **0111**.
- Deploy-window safety:
  - The old web and worker processes keep running for a short time after 0111 runs and keep writing `to_reply`/`done`. So 0111's check constraint still allows them.
  - The new code reads any status other than `'later'` as `open`.
  - Tightening the constraint is the follow-up's job.
- Compat (temporary, removed by the follow-up). The live frontend keeps working until FE Part 3 deploys:
  - `view=to_reply|done` is read as `all`.
  - PATCH `status: 'to_reply'|'done'` is read as `open`.
  - Bulk `action: 'done'` is read as a move to `open`.
  - `counts.toReply` equals `unread`.
  - Rows carry `doneBy: null, doneAt: null, doneVia: null`.
  - Send bodies may still carry `markDone`, and settings PATCH may carry `markDoneOnReply`. Both are accepted and ignored. This matters because `forbidNonWhitelisted: true` would otherwise return 400.
- Tests: owner rule 2026-12-15 ("tests once, before push").
  - Write every test named below, but do not run tests, tsc, lint or build per task.
  - The gate runs ONCE in Task 6.
- Commits use `Asad00713` / `asadmanzoor135@gmail.com` and end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **An old process writes `to_reply` or `done` after 0111 has run.** The row must still be listed in All and counted in `all`/`unread`, and the next sync must rewrite it to `open`. Tests: Task 4 list/counts db spec, Task 3 sync spec.
2. **A Later-until-reply conversation gets a new inbound.** It must return to `open` and be counted in `unread`. A time-based Later with a new inbound must stay in Later. Test: Task 2.
3. **A queued resync job created by the old code** with `{ kind: 'legacy_status' }` or an outbound intent carrying `markDone: true`. It must parse and must not throw, and it must not set any status. Test: Task 3 resync spec.
4. **The live frontend sends `view=done`, a PATCH `{status:'done'}`, or a send with `markDone`.** The response must be 200, not 400. Tests: Task 4 DTO specs, Task 3 send DTO spec.
5. **Undo after Later.** The PATCH `undo` must restore `status: 'open'` and never return a legacy value. Test: Task 4 mutations db spec.

---

### Task 1: Migration 0111 and the schema

**Files:**
- Create: `drizzle/migrations/0111_inbox_open_status.sql`
- Modify: `src/drizzle/schema/inbox-conversations.schema.ts:26-31,65-68,111-143`
- Test: `src/inbox/conversations/open-status-migration.db.spec.ts`. Model it on `src/drizzle/migrate/whatsapp-templates-lifecycle.db.spec.ts`, using `withRollbackDb`, `PLANNER_DB_TESTS=1` and local-only.

**Interfaces:**
- Produces:
  - `INBOX_CONVERSATION_STATUSES = ['open', 'later'] as const`.
  - `InboxConversationStatus = 'open' | 'later'`.
  - `LEGACY_CONVERSATION_STATUSES = ['to_reply', 'done'] as const`, exported with a doc comment: "still allowed by the check until the follow-up migration".
  - Column default `'open'`.
  - Index `inbox_conversations_all_idx`.

- [ ] **Step 1: Write the db spec.** Each case runs inside the rollback harness, which applies the file twice.
  - `'turns to_reply and done into open, leaves later alone'`: seed three conversations with statuses `to_reply`, `done` and `later` (the later one has `later_until` set), execute the file, and expect `['open', 'open', 'later']`.
  - `'a legacy status is still accepted while old processes drain'`: an INSERT with `status = 'done'` succeeds.
  - `'an unknown status is refused'`: an INSERT with `status = 'closed'` fails with `inbox_conversations_status_chk`.
  - `'a new row defaults to open'`: an INSERT without `status` reads back `'open'`.
  - `'the All index exists'`: `pg_indexes` has `inbox_conversations_all_idx` on `(workspace_id, last_message_at DESC, id DESC) WHERE archived_at IS NULL`.
- [ ] **Step 2: Write `0111_inbox_open_status.sql`.** Its header follows the 0110 shape: SAFETY / LOCKS AND COST / NEVER edit / ROLLBACK. The statements, in order:
  ```sql
  SET LOCAL lock_timeout = '10s';
  ALTER TABLE inbox_conversations DROP CONSTRAINT IF EXISTS inbox_conversations_status_chk;
  ALTER TABLE inbox_conversations ADD CONSTRAINT inbox_conversations_status_chk
    CHECK (status IN ('open', 'later', 'to_reply', 'done'));
  UPDATE inbox_conversations SET status = 'open', updated_at = now()
   WHERE status IN ('to_reply', 'done');
  ALTER TABLE inbox_conversations ALTER COLUMN status SET DEFAULT 'open';
  CREATE INDEX IF NOT EXISTS inbox_conversations_all_idx
    ON inbox_conversations (workspace_id, last_message_at DESC, id DESC)
    WHERE archived_at IS NULL;
  ```
  - LOCKS AND COST must say: the UPDATE rewrites every non-Later row, and `CREATE INDEX` blocks writes while it builds. The owner checks the row count on prod first (Task 6).
  - ROLLBACK must say: revert the code first. The old code reads `open` as an unknown status, so a rollback needs `UPDATE … SET status = 'to_reply' WHERE status = 'open'` in a new migration.
- [ ] **Step 3: Update the schema file.**
  - Change the statuses constant, add the legacy constant and set the default `'open'`.
  - The `statusChk` SQL lists the same four values as the migration.
  - Add `allIdx: index('inbox_conversations_all_idx').on(t.workspaceId, t.lastMessageAt.desc(), t.id.desc()).where(sql\`${t.archivedAt} IS NULL\`)`.
  - Keep `INBOX_CONVERSATION_DONE_VIA` and the `done*` columns. Mark them `/** Kept, unread since 0111 (Done removed). */`.
- [ ] **Step 4: Commit.** Message: `feat(inbox): 0111 turns to_reply and done into open`.

### Task 2: Lifecycle without Done

**Files:**
- Modify: `src/inbox/conversations/lib/lifecycle.ts` (whole file)
- Modify: `src/inbox/conversations/lib/undo.ts`
- Test: rewrite `src/inbox/conversations/lib/lifecycle.spec.ts` and update `src/inbox/conversations/lib/undo.spec.ts`

**Interfaces:**
- Produces:
  ```ts
  export type ConversationStatus = 'open' | 'later';
  export function normalizeStatus(raw: string | null | undefined): ConversationStatus; // 'later' → 'later', anything else → 'open'
  export interface LifecycleState { status; laterUntil; laterUntilReply; assigneeUserId; assignedByUserId; assignedAt; lastInboundAt; lastOutboundAt } // no done* fields
  export type SyncIntent =
    | { kind: 'refresh' }
    | { kind: 'outbound'; userId: string; at: Date }
    | { kind: 'manual'; userId: string; status?: ConversationStatus; laterUntil?: Date | null; laterUntilReply?: boolean; assignee?: { userId: string | null } }
    | { kind: 'wake'; laterUntil: Date };
  export interface LifecycleResult { next: LifecycleState; reopened: boolean } // markedDone removed
  export function applyLifecycle(prev, facts, intent, now): LifecycleResult;
  ```
  - `DoneVia` is no longer exported from `lifecycle.ts`. Task 4 makes the contract use `null` in its place.
  - `ThreadFacts` keeps its shape. `lastPlatformOutboundAt`, `unansweredInbound` and `openLegacyInbound` become unused but stay, so callers do not change.

- [ ] **Step 1: Rewrite the spec.** Use the names and assertions below.
  - `'a new thread starts open, inbound or not'`: with `prev` null, for an inbound-only thread, an outbound-only thread and a thread with an outbound intent, `next.status` is `'open'`.
  - `'a newer inbound wakes a Later-until-reply'`: prev is later, laterUntilReply is true and lastInboundAt is older, so the result is `status 'open'`, `laterUntil null`, `laterUntilReply false` and `reopened true`.
  - `'a newer inbound leaves a time-based Later alone'`: laterUntilReply is false, so the result stays `'later'` and `reopened` is false.
  - `'a reply on the platform changes nothing'`: prev is open, and a newer `lastPlatformOutboundAt` with `unansweredInbound: 0` leaves it `'open'`.
  - `'a teammate send changes nothing'`: an outbound intent on an open thread stays `'open'`, and on a later thread stays `'later'`.
  - `'manual open clears Later'` and `'manual later sets its until fields'`.
  - `'wake returns Later to open only for the same laterUntil'`. The case of a different `laterUntil` stays `'later'`.
  - `'assignment is unchanged'`: port the existing assign and unassign cases.
  - `'normalizeStatus reads legacy values as open'`: `normalizeStatus('to_reply')` and `normalizeStatus('done')` return `'open'`, `normalizeStatus(null)` returns `'open'`, and `normalizeStatus('later')` returns `'later'`.
  - `'a legacy prev status is treated as open'`: `prev.status` cast as `'done'` gives `next.status === 'open'`. `applyLifecycle` runs `normalizeStatus` on `prev.status` first.
- [ ] **Step 2: Undo spec.** `'undo of a Later restores open'`: `undoFor({status:'later', …}, {status:'open', …})` returns `{ status: 'open' }`. Port the existing cases from `to_reply` to `open`, and delete the `done` cases.
- [ ] **Step 3: Rewrite `lifecycle.ts`.** Keep steps 1 (wake on reply, later only), the manual and wake branches, and step 7 (the facts timestamps). Delete `CLEAR_DONE`, `DoneVia`, the platform-reply step, the outbound branch body, the `legacy_status` branch and the initial Done states. `undo.ts` only needs its types to follow.
- [ ] **Step 4: Commit.** Message: `feat(inbox): lifecycle keeps Later, drops every Done rule`.

### Task 3: Write paths: sync, resync, send and settings

**Files:**
- Modify: `src/inbox/conversations/services/conversation-sync.service.ts:38-39,80-81,330-520`
- Modify: `src/inbox/conversations/services/conversation-resync.service.ts:10-90,195-210`
- Modify: `src/inbox/inbox.service.ts:96-99,586-600,1683,1762,1870,1905,2218,3561`
- Modify: `src/inbox/conversations/services/comment-actions.service.ts:284`
- Modify: `src/inbox/dto/send-options.dto.ts`, `src/inbox/dto/send-dm-template.dto.ts:48`
- Modify: `src/inbox/conversations/services/inbox-settings.service.ts`, `src/inbox/conversations/dto/inbox-settings.dto.ts`
- Tests: `conversation-sync.db.spec.ts`, `conversation-resync.service.spec.ts`, `inbox.service.actions-sync.spec.ts`, `inbox.controller.reply.spec.ts`, `inbox-settings.db.spec.ts`, `inbox-settings.controller.spec.ts`, `src/inbox/dto/send-options.dto.spec.ts` (create it if missing)

**Interfaces:**
- Consumes (Task 2): `SyncIntent`, `normalizeStatus` and `LifecycleResult`.
- Produces:
  - `SyncResult` without `markedDone`. `reopened` stays.
  - `SendOptions` without `markDone`.
  - `InboxSettings = { defaultLater; notify; replyWindowWarnings; aiQuickReplies }`. `markDoneOnReply` is gone from the type, `DEFAULT_INBOX_SETTINGS` and `KEYS`.
  - The DTOs still declare `markDone?` and `markDoneOnReply?`, each under `@IsOptional() @IsBoolean()` with `/** @deprecated accepted and ignored until FE Part 3 is live. */`.

- [ ] **Step 1: Write the tests.**
  - sync db spec:
    - `'a thread synced after 0111 is open'`: an inbound row gives a conversation with `status 'open'`.
    - `'a row an old process left as done is rewritten to open on its next sync'`: seed the conversation with `status 'done'`, sync it, and read back `'open'`.
    - `'the done columns are never written'`: seed `done_at = X`, sync, and `done_at` is still `X`.
  - resync spec:
    - `'an old legacy_status job runs as a refresh'`: a payload `{ kind: 'legacy_status', userId }` maps to `{ kind: 'refresh' }`.
    - `'an old outbound job with markDone is read without it'`: the payload maps to `{ kind: 'outbound', userId, at }` and has no `markDone` key.
  - actions-sync spec: remove the markDone expectations. `'a reply never changes the status'`: the outbound intent has no `markDone`.
  - send-options dto spec: `'markDone is accepted and ignored'`. `toSendOptions({ markDone: true })` has no `markDone` key, and validating `{ markDone: true }` gives no errors.
  - settings specs: the GET body has no `markDoneOnReply`, and a PATCH with `{ markDoneOnReply: false }` returns 200 and changes nothing.
- [ ] **Step 2: Sync service.**
  - Stop selecting and writing `done_by_user_id`, `done_at` and `done_via`: drop them from the SELECT, the INSERT column list and the `ON CONFLICT … SET`.
  - The loaded `prev.status` goes through `normalizeStatus`.
  - Remove `markedDone` from the results.
- [ ] **Step 3: Resync.**
  - The stored-payload parser keeps accepting `legacy_status` and maps it to `refresh`.
  - The outbound mapping drops `markDone`.
  - The payload type for *new* jobs has no `legacy_status` and no `markDone`.
- [ ] **Step 4: `inbox.service.ts`.**
  - Delete `resolveMarkDone` and `SendOptions.markDone`.
  - Both `legacy_status` call sites become `{ kind: 'refresh' }`.
  - The outbound intents (around `:1683`, `:1762`, `:2218` and `:3561`) lose `markDone`, and `threadHasInbound` loses its now-unused call.
  - Remove `markDone: false` in comment-actions.
- [ ] **Step 5: DTOs and settings.**
  - `toSendOptions` never copies `markDone`.
  - The settings service drops the key everywhere. Its UPDATE ignores `dto.markDoneOnReply`.
- [ ] **Step 6: Commit.** Message: `feat(inbox): no write path sets Done; markDone is accepted and ignored`.

### Task 4: Read paths: contract, list, counts, rows, patch and bulk

**Files:**
- Modify: `src/inbox/conversations/dto/contract.ts:15-20,60-80,105-110,230`
- Modify: `src/inbox/conversations/dto/list-conversations.query.ts`, `src/inbox/conversations/lib/list-cursor.ts`
- Modify: `src/inbox/conversations/services/conversation-list.service.ts:20,48,69-78`
- Modify: `src/inbox/conversations/services/conversation-presenter.service.ts:20-110,154-215,221-245`, `src/inbox/conversations/lib/present-row.ts`
- Modify: `src/inbox/conversations/dto/patch-conversation.dto.ts`, `src/inbox/conversations/dto/bulk.dto.ts`, `src/inbox/conversations/services/conversation-mutations.service.ts:100-115,215-245`
- Tests: `conversation-list.db.spec.ts`, `conversation-presenter.db.spec.ts`, `present-row.spec.ts`, `list-cursor.spec.ts`, `conversation-mutations.db.spec.ts`, `conversations.controller.spec.ts`, `src/inbox/conversations/dto/legacy-inputs.spec.ts` (new)

**Interfaces:**
- Consumes (Task 2): `ConversationStatus` and `normalizeStatus`.
- Produces:
  ```ts
  export type InboxView = 'all' | 'later' | 'scheduled';
  export const LEGACY_VIEWS = ['to_reply', 'done'] as const; // read as 'all'
  export interface InboxCounts { all: number; later: number; unread: number; scheduled: number; answeredToday: { total: number; by: UserRef[] }; /** @deprecated = unread, until FE Part 3 is live */ toReply: number }
  // ConversationRow: status: ConversationStatus; doneBy: null; doneAt: null; doneVia: null  (each marked @deprecated)
  export const BULK_ACTIONS = ['later', 'assign', 'unread', 'open', 'done'] as const; // 'done' @deprecated = 'open'
  ```
  - The query DTO and the PATCH DTO each carry a `@Transform` that maps legacy values before `@IsIn` runs.
  - Views: `to_reply`/`done` become `all`, and the default is `'all'`.
  - Status: `to_reply`/`done` becomes `open`. `@IsIn(['open', 'later'])`.

- [ ] **Step 1: Write the tests.**
  - `legacy-inputs.spec.ts`, using `plainToInstance` and `validate`:
    - `'view=to_reply and view=done list All'`.
    - `'a missing view lists All'`.
    - `'PATCH status done or to_reply means open'`.
    - `'bulk done means open'`.
    - `'status closed is refused'`.
  - list db spec:
    - `'All lists open and leaves out later and archived'`.
    - `'a legacy done row is listed in All'`: insert it raw with `status 'done'`.
    - `'Later lists only later'`.
    - `'Scheduled is unchanged'`: port the existing case.
    - Delete the Done-window cases.
  - list-cursor spec: `'a cursor made for all is refused on later'`. Port the existing view-mismatch case.
  - presenter db spec, `'counts'`: seed open+unread, open+read, later+unread, legacy `done`+unread and archived+unread. Expect `all 3, unread 2, later 1, toReply 2`, with `scheduled` unchanged.
  - present-row spec: `'status is normalised and the done fields are null'`. A record with status `'done'` gives `status: 'open'`, `doneBy: null`, `doneAt: null` and `doneVia: null`.
  - mutations db spec:
    - `'bulk open moves Later back to All'`.
    - `'undo of Later restores open'`.
    - `'later fields without status later are refused'`: port the existing case.
    - Delete the done cases.
  - controller spec: the counts response has the new keys.
- [ ] **Step 2: Contract and DTOs.** Make the type changes above. Put the transforms in the DTO files. `list-cursor`'s `v` type follows `InboxView`.
- [ ] **Step 3: List service.**
  - `const view = q.view ?? 'all'`.
  - Branch order: search, then `scheduled` (unchanged), then `later` (`c.status = 'later'`), else All (`c.status <> 'later'`).
  - Delete `DONE_WINDOW_MS`.
- [ ] **Step 4: Presenter.** The counts SQL becomes:
  ```sql
  count(*) FILTER (WHERE c.status <> 'later')::int AS all_count,
  count(*) FILTER (WHERE c.status = 'later')::int AS later,
  count(*) FILTER (WHERE c.status <> 'later' AND c.unread_count > 0)::int AS unread,
  ```
  - `scheduled` and `answeredToday` stay as they are. Return `toReply: unread`.
  - The row SELECT drops `done_at`, `done_via` and the `ud` users join.
  - `presentRow` returns `status: normalizeStatus(r.status)` and nulls for the three done fields.
- [ ] **Step 5: Mutations.**
  - The bulk patch maps `'open'` and `'done'` to `{ status: 'open' }`.
  - `patchLoaded` normalizes `conv.status` before `undoFor`, so the undo never carries a legacy value.
- [ ] **Step 6: Commit.** Message: `feat(inbox): views all | later | scheduled and counts all, later, unread`.

### Task 5: Maestro, mention search and the channel page

**Files:**
- Modify: `src/maestro/tools/inbox.tools.ts:31,70-80,210-235,240-275`
- Modify: `src/maestro/prompt/system-prompt.ts:130,151`
- Modify: `src/maestro/services/mention-search.service.ts:55`
- Modify: `src/channels/channel-page/services/channel-page.service.ts:170-180`
- Tests: `src/maestro/tools/inbox.tools.spec.ts`, `src/maestro/services/mention-search.service.spec.ts`, `src/channels/channel-page/services/channel-page.db.spec.ts`. Also update `messages-api.runtime.spec.ts`, `claude-agent-sdk.runtime.spec.ts` and `maestro.service.spec.ts` only where they assert the old summary keys or prompt text.

**Interfaces:**
- Consumes (Task 4): `InboxCounts`, `InboxView`, and `ConversationRow.status: 'open' | 'later'`.
- Produces:
  - `get_inbox_summary` returns `{ allConversations, unreadConversations, laterConversations, scheduledConversations, answeredToday }`.
  - `list_conversations` `view` takes `all | later | scheduled`, with default `all`. An unknown value or a legacy view reads as `all`.
  - `suggestedAction(row)` returns `'send a reply'` when `row.status === 'open' && row.unreadCount > 0`, else `null`.

- [ ] **Step 1: Write the tests.**
  - inbox.tools spec:
    - `'summary returns the new counts'`: from counts `{all:5, unread:2, later:1, scheduled:0}`, the summary is `{allConversations:5, unreadConversations:2, laterConversations:1, scheduledConversations:0}`.
    - `'view done or to_reply asks for all'`: the list mock receives `view: 'all'`.
    - `'only an open unread row suggests a reply'`.
  - mention-search spec: `'conversation mentions come from all and later'`.
  - channel-page db spec: `'needs reply lists the channel's unread conversations'`. The list is called with `{ view: 'all', unread: true, channelIds: [id] }`.
- [ ] **Step 2: Implement.**
  - The tool descriptions and system-prompt lines 130/151 name the tabs All, Later and Scheduled. They say `unreadConversations` is the Inbox badge and suggest "3 unread conversations".
  - Mention-search `CONVERSATION_MENTION_VIEWS = ['all', 'later']`.
  - The channel page query is as in the test.
- [ ] **Step 3: Commit.** Message: `feat(maestro): inbox tools speak All, Later and unread`.

### Task 6: The one gate, prod check and PR

- [ ] **Step 1: Search for stragglers.** Run `git grep -n -E "'to_reply'|markDone|toReply|doneVia|DoneVia|markedDone" -- src ':!*.spec.ts'`. The only expected hits are:
  - the compat lines that carry `@deprecated`;
  - `inbox_items` item-level `'done'`;
  - the schema's kept columns and legacy constant.
- [ ] **Step 2: Gate (once).**
  - Run `npx jest src/inbox src/maestro src/channels src/drizzle --maxWorkers=2`.
  - With local Postgres, run `PLANNER_DB_TESTS=1 npx jest src/inbox/conversations/open-status-migration.db.spec.ts --runInBand`.
  - Run `npx nest build`.
  - Compare the `npm run lint` count against `origin/main`.
  - Expected: green, except the known pre-existing `posts/soft-delete/reads-filter-deleted.spec.ts`. Fix failures in one wave and re-run the gate once.
- [ ] **Step 3: Prod row count (owner, before merge).** In the Railway console, run `SELECT status, count(*) FROM inbox_conversations GROUP BY status;`. Above ~200k rows, stop and re-plan the UPDATE in batches.
- [ ] **Step 4: Push, PR and merge** under merge autonomy, when the gates are green and the review is clean. Backend merges and deploys before the frontend PR.

## Follow-up (not this plan)

After FE Part 3 is live, migration **0112**:
- re-runs the UPDATE;
- sets the check to `('open', 'later')`;
- removes every `@deprecated` compat path listed in Global Constraints.
