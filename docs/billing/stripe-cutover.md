# Stripe cutover runbook (new signups → Stripe)

Owner checklist for Railway + the Stripe Dashboard. Do the sections in order.
Every `file:line` is in this repo (`socialmedia-workspace`).

## 1. What changes, what does not

- [ ] **New accounts** (no `provider_subscriptions` row with `is_default = true`) check out with Stripe.
- [ ] **Existing Polar customers stay on Polar.** An account's own `is_default` row decides; the env var is only the fallback for an account with none (`src/billing/providers/provider-registry.service.ts:109-123`, `adapterForSubscription` `:70-77`).
- [ ] **Keep every `POLAR_*` variable and the Polar webhook** (`POST /billing/webhooks/polar`, `src/billing/billing.controller.ts:677`) alive. Polar renewals, cancels and refunds still arrive there.
- [ ] **Rollback** = set `BILLING_PROVIDER=polar` again. Accounts that already subscribed on Stripe stay on Stripe (their own default row wins) — that is correct, do not "move" them.
  - Do **not** roll back by deleting the variable: unset now falls back to `stripe` (`provider-registry.service.ts:87`).
- [ ] **Before this branch deploys:** check Railway has `BILLING_PROVIDER` set explicitly (today `polar`). If it is unset, the deploy alone moves new signups to Stripe before sections 3–5 are done.

## 2. Railway → backend service → Variables

| Variable | Value | Why |
|---|---|---|
| `BILLING_PROVIDER` | `stripe` | Read only in `provider-registry.service.ts:87`. Allowed values: `stripe`, `lemonsqueezy`, `paddle`, `polar` (`src/drizzle/schema/billing.schema.ts:707-712`). **A typo makes every billing call for an account without a provider row 500** (`:88-93`). |
| `STRIPE_SECRET_KEY` | live `sk_live_…` | Required at boot: `StripeService.onModuleInit` throws without it (`src/stripe/stripe.service.ts:11-18`). |
| `STRIPE_WEBHOOK_SECRET` | the **live** endpoint's `whsec_…` (section 3) | Missing → `constructWebhookEvent` throws, so every Stripe webhook returns 500 (`src/stripe/stripe.service.ts:333-339`). A test-mode `whsec_` fails signature checks the same way. |
| `STRIPE_AUTOMATIC_TAX` | `true` **only after** Stripe Tax is set up (section 3e); otherwise leave unset | Only the exact string `true` turns tax on (`src/billing/providers/stripe.adapter.ts:117`). |
| `FRONTEND_URL` | already set | Checkout success/cancel URLs (`stripe.adapter.ts:139-147`). |

- [ ] Set `STRIPE_WEBHOOK_SECRET` and `STRIPE_SECRET_KEY` first, `BILLING_PROVIDER=stripe` **last** (after sections 3–5 pass).

## 3. Stripe Dashboard — LIVE mode (toggle "Test mode" off)

**a. Webhook endpoint** — Developers → Webhooks → Add endpoint
- [ ] URL: `https://<api-host>/billing/webhooks/stripe` (`billing.controller.ts:55` + `:520`; no global prefix).
- [ ] Events — exactly these 14 (the `switch` in `src/billing/services/webhook.service.ts:111-169`):
  `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`,
  `customer.subscription.deleted`, `customer.subscription.trial_will_end`, `invoice.created`,
  `invoice.finalized`, `invoice.paid`, `invoice.payment_failed`, `invoice.payment_succeeded`,
  `payment_method.attached`, `payment_method.detached`, `charge.refunded`, `charge.dispute.created`.
- [ ] Reveal the signing secret → Railway `STRIPE_WEBHOOK_SECRET`.

**b. Customer Portal** — Settings → Billing → Customer portal → **Save** in live mode (the app opens portal sessions with no `configuration`, so the live default is used: `stripe.adapter.ts:546-555`)
- [ ] Payment methods: update **ON** (the app's "update card" deep-links to `payment_method_update`, `:552-554`).
- [ ] **Switch plans: OFF.** **Update subscription quantities: OFF.** Our backend owns entitlements: `customer.subscription.updated` writes only status, `cancel_at_period_end`, period dates and `canceled_at` (`webhook.service.ts:303-317`) and refreshes the provider row's status/dates (`src/billing/providers/stripe-provider-row.util.ts:311-318`). It never reads the price or quantity, so a portal plan/quantity change would bill the customer without changing their limits.
- [ ] Cancellation may stay on: a portal cancel arrives as `customer.subscription.updated` with `cancel_at_period_end` and is handled (`webhook.service.ts:337-349`).

**c. Billing → Revenue recovery**
- [ ] Smart Retries **ON**.
- [ ] Customer emails **ON**: failed payment, expiring card, and "payment requires confirmation / 3D Secure". Renewals that need 3DS have no in-app flow — Stripe's email is the only path.

**d. Settings → Business → Public details**
- [ ] Statement descriptor = the brand name.

**e. Tax (only if collecting tax)**
- [ ] Settings → Tax: origin address + every registration you hold.
- [ ] Then set `STRIPE_AUTOMATIC_TAX=true` and redeploy. Checkout then requires a billing address, collects tax IDs and saves the address on the customer (`src/stripe/stripe.service.ts:99-107`).

## 4. Live prices

Run from `socialmedia-workspace/` on your machine, with the live key and the **production** database
(Railway → Postgres → Connect → *public* URL; the internal `*.railway.internal` host does not resolve locally).
Shell values win over `.env` (dotenv does not override), but double-check your local `.env` is not the one being used:

```bash
STRIPE_SECRET_KEY=sk_live_... DATABASE_URL='postgresql://...public-proxy...' \
  npx ts-node src/drizzle/seeds/stripe-provision.ts
```

- [ ] The banner must say `mode: LIVE` and the live account id (`src/drizzle/seeds/stripe-provision.ts:21-29`). If it says TEST, stop (Ctrl+C).

What it writes (`stripe-provision.ts:31-63`, `src/stripe/price-provisioning.ts`):
- Every `plans` row with `base_price_cents > 0` (FREE skipped, inactive plans **included**) → a monthly USD price, id written to `plans.stripe_price_id`.
- Every `addon_pricing` row (inactive **included**) → a monthly USD price, id written to `addon_pricing.stripe_price_id`.
- It does **not** touch `provider_prices`.
- Idempotent by Stripe **lookup key** in the account the key belongs to, not by DB state (`price-provisioning.ts:34-39`): `plan_<code>_monthly` / `addon_<type>_<plan>` (`:4-11`). Same amount → reused (`:59-66`); amount changed → new price on the same product, lookup key transferred, old price archived (`:68-83`); none → product found by metadata or created, then price created (`:86-108`). Safe to re-run.

Then Railway → Postgres → Console (`psql $DATABASE_URL`):

```sql
SELECT provider, count(*) FROM provider_prices WHERE provider = 'stripe' GROUP BY 1;
```
- [ ] Expect **0 rows**. `CatalogueService.resolveRef` reads `provider_prices` first and only falls back to `plans.stripe_price_id` / `addon_pricing.stripe_price_id` when no active row exists (`src/billing/providers/catalogue.service.ts:34-53`, fallback `:79-103`). Any `stripe` row here overrides what the seed just wrote — if one exists it must hold a live `price_…` id, otherwise delete it.

```sql
SELECT code, stripe_price_id FROM plans WHERE base_price_cents > 0;
SELECT plan_code, addon_type, stripe_price_id FROM addon_pricing ORDER BY 1, 2;
```
- [ ] Every row has a `price_…` id that exists in the **live** Dashboard (Product catalogue). Spot-check one from each query.

## 5. Pre-flip checks (both must return 0 rows)

Every paid, non-ended subscription must have an `is_default` provider row; one without would fall back to the env var and route to Stripe. Ended statuses match `ENDED_STATUSES` (`src/billing/services/subscription.service.ts:44-49`), including Lemon Squeezy's British `cancelled`:

```sql
SELECT s.id, s.user_id, s.plan_code, s.status FROM subscriptions s
WHERE s.plan_code <> 'FREE'
  AND lower(s.status) NOT IN ('canceled','cancelled','expired','incomplete_expired')
  AND NOT EXISTS (SELECT 1 FROM provider_subscriptions p
                  WHERE p.subscription_id = s.id AND p.is_default);
```

No account may already be defaulted to Stripe from test-mode checkouts (its `sub_…` id would not exist in live):

```sql
SELECT p.subscription_id, p.provider_subscription_id, p.provider_status
FROM provider_subscriptions p WHERE p.provider = 'stripe' AND p.is_default;
```

- [ ] Both empty → set `BILLING_PROVIDER=stripe`. Any row → stop and resolve it first.

## 6. Test-mode leftovers in `stripe_customers`

Users who checked out under a test key have `stripe_customers` rows with test `cus_…` ids. **No manual cleanup needed**: on their next checkout `getOrCreateStripeCustomer` asks Stripe, and on `resource_missing`/deleted creates a live customer and updates the **same** row (`src/billing/services/customer.service.ts:22-31`, `:42-54`, `:85-92`).
Note: only checkout repairs it. Until then `syncPaymentMethods` uses the stored id unchecked (`customer.service.ts:107-118`) and fails for that user — harmless, they have no live Stripe subscription.

## 7. Smoke test after the flip (real card, throwaway account)

- [ ] Sign up → pick **Basic** in onboarding → pay. Lands back on `/onboarding/plan?checkout=success` (`stripe.adapter.ts:140-146`). Dashboard: one paid invoice; webhook deliveries all 200.
- [ ] Upgrade to **Pro** mid-cycle → an invoice is created and paid **immediately** for the price difference over the **remaining days only** (`always_invoice` + `error_if_incomplete`, `stripe.adapter.ts:209-218`).
- [ ] Add **one extra channel** → immediate prorated charge (`src/stripe/stripe.service.ts:194-200`).
- [ ] Remove it → **no refund/credit**; the upcoming invoice is smaller (`proration_behavior: 'none'`, `stripe.service.ts:216`, `:223-225`).
- [ ] Cancel → access continues to period end; Dashboard shows "Cancels on …".
- [ ] Refund every charge in Dashboard → Payments. `charge.refunded` must deliver with 200.

## 8. Known limits

- A card that needs 3D Secure on an **upgrade or add-on** is refused with "Your card was not charged and nothing changed…" (`src/billing/providers/stripe-payment-error.util.ts:11-13`); nothing is applied. No in-app 3DS flow yet.
- **Downgrades apply at renewal**: Stripe's price is swapped with `none` and the app keeps the old plan until the period ends (`stripe.adapter.ts:161-163`, `webhook.service.ts:351-352`).
- **Annual billing is not supported**: every price is monthly (`src/stripe/price-provisioning.ts:26`).
