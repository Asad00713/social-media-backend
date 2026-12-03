# Maestro — durable per-turn traces (audit item #8)

Status: **BUILT, reviewed, verified against Postgres 17.** Migration `0102`,
`TurnTraceService`, collection in `streamMessage`, **129 tests** over the
trace itself plus a **33-test DI guard**, 10/10 mutations killed. Decisions
that changed during the build are marked 🔄.
Date: 2026-12-02. Written against `origin/main` (`cae8f1ca`), after #7 shipped.

## The gap, from the code

A turn's whole working record is SSE-only and dies when the stream closes:

- `tool_call` / `tool_result` are translated straight to SSE and never stored
  (`maestro.service.ts:1239` and `:1245`) — `grep` over `src/maestro/` for
  `toolCalls`/`thinkingSteps` finds **nothing**.
- `thinking_delta` likewise (`:1201`).
- `costUsd` is computed by both runtimes, transmitted in `usage`/`done`, and
  **discarded** — only the credit count is kept.
- Server-side duration is never measured at all. `#7` added `startedAt`/
  `endedAt`, so a turn's wall time is now derivable, but nothing per step.

⚠ **Traces cannot be backfilled.** Every turn served up to now is
unreconstructible, so the cost of waiting is permanent.

## The one decision to make first: where a trace lives

The audit flagged this as the only tear-up risk here, so it is settled before
any code.

### Rejected: the existing `chat_messages.metadata` jsonb

Tempting, because the slots already exist — `toolCalls` and `thinkingSteps`
are already declared on the schema (`chatbot.schema.ts:86`, `:93`) from the
predecessor chatbot, and `maestroMedia` etc. already ride there.

But:
- ⚠ **`getConversationMessages` is NOT paginated** (`maestro.controller.ts:245`
  takes only a conversation id). The whole thread goes to the browser on every
  open. Tool args and outputs are the largest thing a turn produces — a media
  search alone carries an item list — so every reload would ship every past
  turn's full trace to the panel, which needs none of it.
- ⚠ There is **no size guard on `metadata` anywhere today** (`grep` for a
  stringify/length check finds none). Traces are exactly the field that would
  find that out, in production, as a row that will not save.
- A trace is operator data with a different lifetime from a message. Mixing
  them means one cannot be pruned without rewriting the other.

### Chosen: its own table, `maestro_turn_traces`

One row per turn, written once at the end, never read by the chat path.

```
id            uuid pk
message_id    uuid  -> chat_messages.id  ON DELETE SET NULL  (the turn row #7 opens)
              -- 🔄 CHANGED from CASCADE during the build, see below
workspace_id  uuid  not null        -- tenant scope, for pruning and queries
user_id       uuid  not null
conversation_id uuid not null
model         varchar(100)
status        varchar(16)           -- mirrors maestroTurn.status at close
started_at / ended_at  timestamptz
duration_ms   integer               -- measured, not derived at read time
input_tokens / output_tokens  integer
cost_usd      numeric(12,6)         -- the figure we currently throw away
billed_credits integer              -- what the workspace was actually charged
steps         jsonb                 -- the per-step array, see below
created_at    timestamptz default now()
```

Indexes: `(workspace_id, created_at desc)` for operator queries, and a
PARTIAL `(message_id) WHERE message_id IS NOT NULL` unique index so a turn
cannot write two traces while any number of orphans may coexist.

### 🔄 `message_id` is SET NULL, not CASCADE

The plan said CASCADE, reasoning that a trace should never outlive its turn.
A test disproved it. The product DELETES the turn row when a turn produced
nothing a reader should see — no text, no media, no card — because an empty
assistant bubble reads as Maestro having answered with silence. But "ran three
tools, then stopped before writing a word" is exactly that case, and it is
also the single most diagnostic turn there is. Under CASCADE tracing it was
impossible: the row it hung off was gone by design.

A nullable `message_id` keeps it. What ran DID run, and that stays true once
the bubble leaves the transcript; `workspace_id` and `conversation_id` keep
the orphan findable.

#### 🔴 And SET NULL alone did NOT achieve that

The review caught this, and it was my bug. `ON DELETE SET NULL` fires when the
parent is deleted **after** the child exists. Here the row is deleted
**before** the trace is inserted, so naming it is a plain foreign-key
violation — and the turn the nullable column was introduced to rescue silently
got no trace at all.

Verified against Postgres 17 rather than reasoned about:

| | result |
|---|---|
| parent deleted AFTER child exists | `message_id` nulled ✅ |
| INSERT naming an already-deleted parent | **FK violation** ❌ |

My test could not see it: `record` is a jest mock, and the test only asserted
it had been *called*. Fixed by a `turnRowExists` flag — the WRITER passes
null. SET NULL still earns its place for the other direction: a turn row
deleted later leaves its trace behind rather than erasing it.

`steps` holds one entry per tool call:

```ts
{
  seq: number
  name: string
  args: unknown          // TRUNCATED, see below
  ok: boolean
  durationMs: number     // measured per call
  output?: unknown       // TRUNCATED
  error?: string
}
```

Thinking is kept as `thinkingChars` (a count), not the text: the reasoning is
already replayed to the model from history, and storing it doubles the row for
something no operator query asks.

### Truncation is part of the design, not a follow-up

Each `args`/`output` is JSON-stringified and capped (**4 KB each, 64 KB per
trace**), with `{ truncated: true, bytes: N }` recorded when it is cut. A
trace exists to answer "what did the agent do and what did it cost" — the full
payload of a media search is not that, and an uncapped row is how this becomes
the next `error_logs` (738MB / 2.1M rows, [[project-error-logs-blowup]]).

## Backend changes

1. **Migration `0102_maestro_turn_traces.sql`.** ✅ Verified against
   `origin/main`: latest there is `0101_brand_voice`, and no branch holds a
   higher number. `main` is the deploy branch, not `Development`
   ([[project-main-vs-development-diverged]]). One `CREATE TABLE` + two
   indexes. No change to an existing table, so it cannot break a running
   deploy.
2. **`TurnTraceService`** (`src/maestro/services/`): `record(trace)`, which
   never throws — a trace failing must not fail a turn that already answered.
   Wrapped in try/catch and logged, the way `resolveTone` degrades.
3. **Collect in `streamMessage`.** A `steps: TraceStep[]` array beside the
   existing `partialText`/`usage` state (so the `finally` can see it):
   - `case 'tool_call'`: push `{ seq, name, args, startedMs }`.
   - `case 'tool_result'`: close the matching step — `ok`, `durationMs`,
     `output`. ⚠ Match by the step's **id**, not by name: a turn can call the
     same tool twice, and the SDK runtime already resolves `tool_use_id` →
     name for exactly this reason.
   - `case 'thinking_delta'`: `thinkingChars += text.length`.
4. **Write it where the turn closes.** Both places that finalise the turn row
   — the success path and the `finally` — call `record`. One helper, guarded by
   a `traced` flag, mirroring `#7`'s `meterTurn`/`metered` pattern exactly;
   that is the proven shape for "must happen once, on every exit path".
4b. 🔄 **The success-path call is WRAPPED in try/catch too.** `record` is
   fail-soft by contract, but a test proved the contract is not enough: a
   rejection on the success path lands in `streamMessage`'s own `catch`, which
   yields an `error` event — so a user holding a finished answer would be told
   the turn failed because its diagnostics did. Belt and braces: the contract
   lives in one class, the consequence of breaking it lives at the call site.
5. **`costUsd` stops being discarded**: `usage.costUsd` goes into the trace.
   ⚠ It is the SDK's **client-side estimate**, not billing truth — the Agent
   SDK docs say so outright. Column comment must record that, so nobody later
   reconciles invoices against it.
6. **Sweeper.** `StrandedTurnSweeperService` closes abandoned turns; a trace
   for one is impossible (the process died), so nothing to add. The CASCADE on
   `message_id` means a deleted empty turn row takes its trace with it.

## What is NOT in this effort

- **No API and no UI.** The audit asks for traces to exist and be
  reconstructible; reading them back is the next thing, and an operator can
  query the table directly meanwhile (Railway UI, per
  [[reference-railway-prod-db-console]]).
- **No retention/pruning job.** Worth having, but it needs a retention answer
  from Asad first, and the truncation caps keep growth bounded until then.

## Verified against real Postgres, not just mocks

Migration 0102 was executed verbatim against a throwaway local PG 17 database
inside `BEGIN … ROLLBACK`, with stub parent tables. Each row is a thing a unit
test cannot show:

| | |
|---|---|
| migration applies | ✅ clean, 3 indexes |
| `status = 'running'` | ✅ refused |
| negative `duration_ms` | ✅ refused |
| `steps` as a jsonb object | ✅ refused |
| INSERT naming a deleted turn row | ✅ refused (the bug above) |
| two orphan traces | ✅ both allowed |
| a second trace for one turn | ✅ refused |
| turn row deleted later | ✅ trace survives, id nulled |

Schema and migration were also compared column by column: all 17 agree on
name, order and nullability, and both index names match.

## Tests

**129 written, all green** — 14 over the caps, 13 over the service, 13 over
collection in `streamMessage`. Two found real bugs in my own first cut:

- 🔴 **The trace cap undercounted by ~2 KB over 40 steps.** It summed each
  step measured alone, which ignores the array's own punctuation. Rewritten to
  measure the serialised ARRAY on each step: strip every step to its identity
  first, then buy payloads back from the front.
- 🔴 **A failing trace write emitted an `error` to the user** (the wrap above).

A code review then found three more, all mine:

- 🔴 **The FK violation above** — the most serious, and invisible to my tests.
- 🔴 **Late steps lost their args.** Budget was traded a whole step at a time,
  so 25 of 40 steps lost args that together cost 471 bytes of a 65,536-byte
  budget. Now spent in two passes: args for every step (all or nothing), then
  outputs from the front.
- 🔴 **The preview sliced escaped JSON and split UTF-8.** `'é'.repeat(5000)`
  came back starting with a stray `"` and ending in U+FFFD. Now cut by code
  point from the value, then trimmed to a byte ceiling.

Plus two smaller ones: the size guard failed OPEN on an unmeasurable array
(wrong default for a guard whose whole reason is the `error_logs` blowup), and
`bytes: 0` could not be told apart from "unserialisable" — now carries a
`reason`.

## A DI guard came out of this

`MaestroService`'s constructor now takes **31** services, and adding one is a
one-line edit in two files. Forgetting the second compiles perfectly —
`nest build` type-checks the constructor without knowing anything about DI,
and every unit test passes because they all construct the service by hand.
The failure surfaces only when Nest builds the container, at BOOT, in
production. Same shape as the `workspacePurge` bug, so same remedy as
`cron-providers.spec.ts`: walk the source.

⚠ Reachability has three forms here, and a checker handling only the
obvious two reports five FALSE failures: own `providers`; an imported
module's `exports`; and an imported module RE-EXPORTING a module or spreading
a `Provider[]` constant (`WorkspaceMembersModule` → `WorkspaceRoleModule`,
`InboxModule` → `...CONVERSATION_API_EXPORTS`).

## Mutation testing

10 mutations, **10 killed**. Two survived the first pass, and both meant a
test was vacuous:

- **matching steps by NAME instead of id survived** — my "same tool twice"
  test emitted call/result pairs sequentially, so only one step was ever open
  and a name lookup found the only candidate. Replaced with two calls to the
  same tool open at once, resolving in reverse.
- **the size guard failing OPEN survived** — nothing fed it an unmeasurable
  array, because `capField` sanitises first. `overCap` is now exported so the
  rule has a direct test.

Then:

- a turn that calls two tools records two steps, in order, with the right
  names and `ok`
- the SAME tool called twice records two distinct steps (the id-matching bug
  this would otherwise have)
- an oversized arg is truncated and marked, and the whole trace stays under cap
- a STOPPED turn still records its trace (the `finally` path)
- a trace is recorded exactly once, never twice
- a trace write that throws does not fail the turn
- `costUsd` and the billed credits both land
- duration is measured, not zero

Mutation-test each, per project discipline.

## Safety / constraints

- ⚠ **A migration hits prod.** Numbering verified against `origin/main`;
  additive `CREATE TABLE` only.
- Never `db:push`.
- `record` must be fail-soft: a turn that answered must not fail because its
  trace did not save.
