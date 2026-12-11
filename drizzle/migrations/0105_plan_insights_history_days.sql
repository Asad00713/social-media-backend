-- 0105 - Insights history per plan: FREE 30, BASIC 90, PRO 365, MAX 730.
--
-- WHY
-- Owner decision 2026-12-11, to match what competitors offer. Insights
-- history was FREE 14 / BASIC 30 / PRO 90 / MAX 90 days. It becomes FREE 30,
-- BASIC 90, PRO 365 and MAX 730. ENTERPRISE keeps what it has, unless the
-- value is missing or a limit below 730, in which case it becomes 730.
-- The value lives in plans.features.insightsHistoryDays (jsonb). It is read
-- on every Insights and Audience request by
-- SubscriptionLookupService.getInsightsHistoryDays and applied by
-- clampHistory. src/drizzle/seeds/plans.seed.ts writes the same numbers, but
-- the seed never runs on production, so only this migration changes them
-- there.
--
-- WHAT IT TOUCHES
-- Only the insightsHistoryDays key of plans.features, on rows matched by
-- code. jsonb_set keeps every other key in features; a NULL features becomes
-- an object holding just this key. A plan row that does not exist is not
-- updated, and nothing is inserted.
-- ENTERPRISE is replaced only when the value is missing, not a number, or a
-- positive number below 730. A number of 730 or more stays. So does a number
-- of 0 or below: the reader treats a non-positive value as no limit at all
-- (UNLIMITED_HISTORY = -1), so writing 730 over it would shorten the plan.
-- A missing key also reads as no limit today; the owner chose 730 for it.
--
-- SAFETY
-- The boot migrator runs this file in ONE transaction; no BEGIN/COMMIT. Data
-- only: no schema change. Idempotent: each statement writes a fixed value,
-- and the ENTERPRISE one only raises a value below 730 to 730, so a second
-- run changes nothing. The old backend reads the same key and simply sees the
-- new numbers, so applying this before the deploy is safe.
--
-- LOCKS AND COST
-- Row locks on at most five rows of plans, a table of a handful of rows. No
-- table is scanned in any way that matters, rewritten or locked beyond ROW
-- EXCLUSIVE. `SET LOCAL lock_timeout = '10s'` still comes first, so a
-- blocked deploy fails fast and rolls back. Retry the deploy.
--
-- NEVER edit this file after it has been applied: the migrator's checksum
-- guard refuses to boot. Write a new migration for any later change.
--
-- ROLLBACK
-- A new migration writing the old values (FREE 14, BASIC 30, PRO 90, MAX 90).
-- No code depends on the new numbers; clampHistory takes any positive value.

SET LOCAL lock_timeout = '10s';

UPDATE plans SET features = jsonb_set(coalesce(features, '{}'::jsonb), '{insightsHistoryDays}', '30'::jsonb) WHERE code = 'FREE';

UPDATE plans SET features = jsonb_set(coalesce(features, '{}'::jsonb), '{insightsHistoryDays}', '90'::jsonb) WHERE code = 'BASIC';

UPDATE plans SET features = jsonb_set(coalesce(features, '{}'::jsonb), '{insightsHistoryDays}', '365'::jsonb) WHERE code = 'PRO';

UPDATE plans SET features = jsonb_set(coalesce(features, '{}'::jsonb), '{insightsHistoryDays}', '730'::jsonb) WHERE code = 'MAX';

-- CASE, not AND/OR: Postgres does not promise to evaluate a WHERE clause left
-- to right, and the numeric cast must never meet a non-number.
UPDATE plans SET features = jsonb_set(coalesce(features, '{}'::jsonb), '{insightsHistoryDays}', '730'::jsonb) WHERE code = 'ENTERPRISE'
  AND CASE
    WHEN jsonb_typeof(features -> 'insightsHistoryDays') = 'number'
      THEN (features ->> 'insightsHistoryDays')::numeric > 0
        AND (features ->> 'insightsHistoryDays')::numeric < 730
    ELSE true
  END;
