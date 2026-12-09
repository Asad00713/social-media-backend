# Audit #9 — per-workspace daily AI cap + 80% / 100% alerts

Status: **APPROVED 2026-12-09** — the owner's answer to the open questions was
"do what you recommend, what other apps do".

The audit's words: *"No daily cap, no alert thresholds. Monthly only; a
workspace can burn the month in an hour."*

## What other apps do (researched 2026-12-09)

| | pattern |
|---|---|
| alerts | **80% warn, 100% block** is the default almost everywhere — Tines (80 + 100 by default), Eraser (emails admins at 80 and again at 100), Framer (warns admins at 80, pauses at 100), Chargebee's recipe (warn, then a 100% hard gate) |
| daily + monthly | a daily limit runs **alongside** the monthly one and does not replace it (Lovable: "a daily limit does not replace a monthly default"; B12 shows two counters) |
| day boundary | **00:00 UTC** (Lovable) |
| who is told | the workspace's **admins / owner**, not every member |
| BYOK | no source covers it — decided from first principles below |

## The decisions

1. **Daily limit = 10% of the workspace's monthly allowance, floor 100 credits.**
   - "Monthly allowance" = plan credits + purchased extras — the same total the
     monthly check already uses. A team that just BOUGHT credits gets a bigger
     day, not a refusal.
   - 10% of a 30-day month is **3× an average day**: room for a heavy day, no
     room to burn the month in one.
   - The floor keeps small allowances usable: Free (100/month) is effectively
     uncapped per day, so the first-week run (~33 credits in one go) never hits
     it.
   - Basic 10k → 1,000/day · Pro 20k → 2,000/day · Max 50k → 5,000/day.
   - A **derived rule, not a plan column** — see below.
2. **BYOK is exempt** from the daily cap and its alerts. Its turns are paid on
   the workspace's own Anthropic key, so a spend cap protects nobody. Already
   true by construction: Maestro skips the budget check for `keySource ===
   'byok'`, and BYOK usage is recorded `billable: false`, which never touches
   the counters.
3. **Alerts go to the workspace OWNER**, through the existing `billing_alert`
   event — the same person and switch as payment alerts.
   - **Monthly 80% and 100%:** bell + email. At most two emails a month.
   - **Daily 80% and 100%:** bell only. An email on every busy day trains people
     to filter the one that matters; the refusal itself already says it in the
     moment.
4. **The day resets at 00:00 UTC**, and every refusal says when.

## 🔄 Design change from the first draft: a counter, not a SUM over the log

The first draft summed `ai_usage_log` for today. Recon killed that:

- 🔴 **`drip.processor.ts` charges credits through `deductTokens` and never
  writes `ai_usage_log`.** A SUM would silently not see drip spend — a daily cap
  with a hole in it.
- `ai_usage_log` has **no index** beyond its primary key; a per-request SUM over
  an append-only log is a scan that grows forever (`error_logs`: 738 MB / 2.1M
  rows is what that becomes).
- BYOK rows (`operation` suffixed `_byok`) and failed rows would have to be
  filtered out correctly, forever.

Instead: **`workspace_usage.ai_tokens_used_today` + `ai_tokens_day`**, bumped
**in the same atomic UPDATE** that already bumps `ai_tokens_used_this_month`.
The two writers of that monthly counter (`TokenTrackingService.recordUsage`
and `AiTokenService.deductTokens`) are the only places it moves, so the daily
counter cannot drift from the monthly one. O(1) read, no index, no hole.

```sql
ai_tokens_used_today = CASE WHEN ai_tokens_day = <today UTC>
                            THEN ai_tokens_used_today + n ELSE n END,
ai_tokens_day        = <today UTC>
```

A read treats a stale `ai_tokens_day` as 0 used — no reset job needed.

## Why derived, not a plan column

⚠ `workspace_usage` **caches** plan limits; the `plans` seed fix had exactly
that bug (both paying accounts got Free limits). A new `plans.ai_tokens_per_day`
would be a second cached value to keep in step. Deriving the daily limit from
the monthly total that is ALREADY read at check time cannot go stale.

## There are two meters, and both must enforce it

| meter | callers |
|---|---|
| `TokenTrackingService.checkBudget` | chatbot, **Maestro** |
| `AiTokenService.checkTokens` | drip (reads `tokensAvailable`, not `hasAccess`!), alt-text, first-week, `executeWithTokens` |

Both go through one pure function (`src/ai-usage/daily-cap.ts`). `checkTokens`
returns `tokensAvailable = min(monthly left, daily left)` — drip reads that
field, so capping only `hasAccess` would have left drip uncapped.

`getUsageSummary` must agree with `checkBudget` (its own doc comment says so),
so it carries the daily numbers too.

⚠ Maestro's refusal was hard-coded **"wait for the monthly reset"**. On a daily
refusal that is false, so the message comes from the verdict.

## Alerts: once per threshold per period

`ai_usage_alerts`, the `billing_payment_alerts` shape: a UNIQUE `alert_key`
claimed with `INSERT … ON CONFLICT DO NOTHING RETURNING`; only the winner
notifies. Keys:

- `<workspaceId>:day:<YYYY-MM-DD>:80` / `:100`
- `<workspaceId>:month:<resetDate>:80` / `:100`

Kept apart from `notifications`, whose rows a user can delete — a deleted bell
must not re-arm the alert. Evaluated after each charge, from the counters the
UPDATE returned; never throws into the charge.

## Migration 0103 (hand-written, one transaction)

- `workspace_usage`: `ai_tokens_used_today integer NOT NULL DEFAULT 0`
  (metadata-only on PG 11+), `ai_tokens_day date` (nullable).
- `ai_usage_alerts` table + CHECKs (`scope IN ('day','month')`,
  `threshold IN (80,100)`).
- `notification_type` gains `ai_usage_alert` (`ADD VALUE IF NOT EXISTS`, the
  `0080` precedent).

`main`'s latest is `0101`; `0102` is the open traces PR. The migrator runs every
unapplied file in filename order and tolerates gaps (`planMigrations`), so
either can merge first.

## Build order

1. Migration 0103 + schema; verify against local PG 17 inside `BEGIN …
   ROLLBACK`, including the CHECKs that must refuse.
2. `daily-cap.ts` (pure): limit, used-today, verdict. Unit tests.
3. Both meters: the counter in the UPDATE, the verdict in the check. Tests that
   prove **both** refuse, and that drip's `tokensAvailable` is capped.
4. `AiUsageAlertsService` + `AiUsageModule`. The meters do NOT inject it: they
   emit `ai.credits.charged` (`@nestjs/event-emitter`, 3.x — 12.x is ESM-only
   and breaks jest) and the service listens with `{ async: true }`, so a charge
   never waits on, or fails with, an alert. AppModule imports `AiUsageModule`
   once. Injecting it directly was tried first: it dragged EmailModule (and
   Redis) into every module that meters AI, and `ai.module.di.spec.ts` hung.
5. Maestro + chatbot refusal messages from the verdict.
6. Mutation-test: `>=`→`>`, drop the floor, drop the stale-day reset, drop the
   claim. Each must fail a test.
7. Frontend: the new bell type (`ai_usage_alert`) → billing page.

## Out of scope

- No per-user daily cap; workspace-level only.
- No admin UI for the ratio — it is a constant (`DAILY_SHARE`, `DAILY_FLOOR`).
- No change to the monthly cap's behaviour.

🔑 Never `db:push`. The migration ships through the normal `main` deploy.

Sources: [Tines AI credit limit alerts](https://www.tines.com/stories/docs/admin/ai-credit-limit-alerts/),
[Lovable usage limits and alerts](https://docs.lovable.dev/features/usage-limits-and-alerts.md),
[Eraser usage-based pricing](https://docs.eraser.io/docs/usage-based-pricing),
[Framer AI credits](https://www.framer.com/help/articles/how-ai-credits-and-agents-pricing-work/),
[Chargebee thresholds & alerts](https://www.chargebee.com/billing/usage-based/build-usage-alerts-recipe/),
[B12 AI message credits](https://support.b12.io/en/v3/ai-message-credits).
