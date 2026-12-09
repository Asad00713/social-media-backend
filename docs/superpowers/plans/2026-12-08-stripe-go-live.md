# Stripe Go-Live Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the existing Stripe adapter safe for real money, so new signups can be switched to Stripe with `BILLING_PROVIDER=stripe` while existing Polar customers stay on Polar.

**Architecture:** No new architecture. The fixes stay inside the Stripe boundary:
- `src/stripe/stripe.service.ts`
- `src/billing/providers/stripe*.ts`
- `src/billing/services/webhook.service.ts`
- `src/billing/services/customer.service.ts`

Upgrades and add-on increases charge at once, all or nothing (`always_invoice` + `error_if_incomplete`). Decreases and downgrades bill nothing now (`none`). Tax is behind an env flag, so the owner's tax decision needs no code change.

**Tech Stack:** NestJS, Drizzle, Jest, Stripe Node SDK (API `2025-12-15.clover`); the frontend uses React + Vitest.

**Spec:** the 2026-12-08 read-only audit (three agents, verified in code). Summary in memory `project_stripe_cutover.md`. Stripe behaviour used below:
- `always_invoice` "creates prorations, invoices them and attempts to collect" ([update a subscription](https://docs.stripe.com/api/subscriptions/update)).
- With `error_if_incomplete`, a failed charge (including one needing 3DS) returns 402 "and the subscription update does not go into effect" ([pending updates](https://docs.stripe.com/billing/subscriptions/pending-updates)).
- Checkout tax: `automatic_tax[enabled]` plus `customer_update[address]=auto` for an existing customer ([Checkout taxes](https://docs.stripe.com/payments/checkout/taxes), [tax IDs](https://docs.stripe.com/tax/checkout/tax-ids)).

## Global Constraints

- **Branches:**
  - backend `fix/stripe-go-live` off `origin/main`;
  - frontend `fix/billing-processor-copy` off `origin/main`.
- **Commit author email:** `asadmanzoor135@gmail.com`. Name: backend `Asad00713`, frontend `asad00712`.
- **No DB migration.** Every column used already exists on prod.
- Polar, Paddle and Lemon Squeezy code is not touched. Existing Polar customers must keep routing to Polar.
- **Env flag:** `STRIPE_AUTOMATIC_TAX`. Exactly the string `'true'` enables tax; anything else (including unset) leaves it off.
- **User-facing error for a refused charge** (copy fixed):
  `Your card was not charged and nothing changed. Your bank declined the payment or asked to confirm it. Update your card from Billing and try again.`
- Prettier and lint: no new errors versus `main`. Compare per file, the same counting method used for PR #308.
- No merge without the owner's explicit go. Before merging, run the frontend prod build (`npm run build`).

## Review Focus

1. **3DS on upgrade.** A card that needs 3DS on an upgrade gets a 402. Expected: the plan stays the same at Stripe and locally, and the user sees the fixed message, not a 500. *(Task 1 test.)*
2. **Add-on decrease.** Lowering an add-on quantity must create no credit or refund. Expected: `proration_behavior: 'none'`, and no invoice call. *(Task 2 test.)*
3. **Missing add-on price on plan change.** The account holds an add-on whose new-plan price is missing from the catalogue. Expected: it throws before any Stripe call, so the base plan is not swapped alone. *(Task 1 test.)*
4. **Stale customer id.** A customer id saved in test mode is used against the live key. Expected: a new customer is created and the existing row is UPDATED. Inserting would break uniqueness on `user_id`. *(Task 4 test.)*
5. **Pause overwritten.** A paused subscription receives `customer.subscription.updated` with `status: 'active'` and `pause_collection` set. Expected: both `subscriptions.status` and the provider row stay `paused`. *(Task 5 test.)*

---

## File map

**Backend**

| File | Change |
|---|---|
| `src/billing/providers/stripe-payment-error.util.ts` | Create. Maps a Stripe 402 or card error to the fixed `BadRequestException`. |
| `src/billing/providers/stripe.adapter.ts` | Modify: `createCheckout`, `changePlan`, `changeAddonQuantity`. |
| `src/stripe/stripe.service.ts` | Modify: `createCheckoutSession`, `addSubscriptionItem`, `updateSubscriptionItem`, `deleteSubscriptionItem`, `updateSubscription`. Remove `invoiceSubscriptionImmediately` and `saveProrationInvoiceToDatabase` if they have no other callers. |
| `src/billing/services/plan-change.service.ts` | Modify: drop the `invoiceStripeProrationsImmediately` call at `:396-405` and its import at `:30`. |
| `src/billing/providers/stripe-immediate-invoice.util.ts` | Delete (no callers left). |
| `src/billing/services/customer.service.ts` | Modify: verify a stored customer id before reusing it. |
| `src/billing/providers/stripe-provider-row.util.ts` | Add `effectiveStripeStatus`; use it in `refreshStripeProviderRowStatus`. |
| `src/billing/services/webhook.service.ts` | Modify: `subscription.updated` uses `effectiveStripeStatus`. |
| `src/billing/billing.controller.ts` | Modify: a bad signature returns 400. |
| `src/billing/providers/payment-provider.interface.ts` | Modify: fix the `createCheckout` doc comment (`:147-152`), which says Stripe ignores `returnTo`. |
| `STRIPE_CLI_SETUP.md` | Fix the event list. |
| `docs/billing/stripe-cutover.md` | Create: the owner's runbook. |

**Frontend**

| File | Change |
|---|---|
| `src/features/billing/components/plan-billing/billing-legal-row.tsx:38` (+ its test) | Copy fix. |
| `src/features/onboarding/components/plan-step.tsx:59` | Copy fix. |

---

### Task 1: Upgrades charge now, all or nothing; plan change swaps add-on prices too

**Files:**
- Create: `src/billing/providers/stripe-payment-error.util.ts` and `.spec.ts`
- Modify:
  - `src/billing/providers/stripe.adapter.ts:118-163` (`changePlan`)
  - `src/billing/services/plan-change.service.ts:30,391-405`
- Delete: `src/billing/providers/stripe-immediate-invoice.util.ts`
- Test: `src/billing/providers/stripe.adapter.spec.ts`. Extend `it('sends the new price id to Stripe when changing plan')` at `:308` and add new cases.

**Interfaces:**
- Produces:
  - `export const STRIPE_CHARGE_REFUSED_MESSAGE: string`, holding the Global Constraints copy.
  - `export function asStripeChargeRefusal(err: unknown): BadRequestException | null`. It returns the exception when `err` has `statusCode === 402` or `type === 'StripeCardError'`; otherwise `null`.
  - Tasks 2 and 3 use both.

- [ ] **Step 1: Write the failing tests** in `stripe-payment-error.util.spec.ts`:
  - `asStripeChargeRefusal({statusCode: 402})` → message equals `STRIPE_CHARGE_REFUSED_MESSAGE`.
  - `asStripeChargeRefusal({type: 'StripeCardError'})` → not null.
  - `asStripeChargeRefusal(new Error('boom'))` → null.
  - `asStripeChargeRefusal({statusCode: 500})` → null.

  And in `stripe.adapter.spec.ts`:
  - **`'charges an upgrade now and refuses it whole if payment fails'`:**
    - `changePlan(1, 'MAX', 'up')`;
    - `updateSubscription` is called with `proration_behavior: 'always_invoice'` and `payment_behavior: 'error_if_incomplete'`.
  - **`'bills nothing now on a downgrade'`:**
    - `changePlan(1, 'BASIC', 'down')` → `proration_behavior: 'none'`;
    - no `payment_behavior` key.
  - **`'swaps live add-on prices to the new plan in the same call'`:**
    - Rows: BASE_PLAN `si_base`, a live stripe EXTRA_CHANNEL `si_ch`, and a stripe EXTRA_MEMBER with `providerStatus: 'canceled'`.
    - `items` equals `[{id:'si_base', price:<MAX base>}, {id:'si_ch', price:<MAX EXTRA_CHANNEL>}]`.
    - The canceled row is excluded.
    - After the call, each swapped row's `providerPriceId` is updated.
  - **`'resolves every price before touching Stripe'`:**
    - `catalogue.resolveRef` rejects for `EXTRA_CHANNEL`;
    - `changePlan` rejects and `updateSubscription` was never called.
  - **`'turns a 402 into the fixed message and writes nothing'`:**
    - `updateSubscription` rejects `{statusCode: 402}`;
    - expect `BadRequestException` with `STRIPE_CHARGE_REFUSED_MESSAGE`;
    - no `db.update` call.

- [ ] **Step 2: Run them and see them fail.**
  `npx jest src/billing/providers/stripe-payment-error src/billing/providers/stripe.adapter --silent` → FAIL (missing module; wrong `proration_behavior`).

- [ ] **Step 3: Implement.**
  - **`changePlan`:**
    - Live add-on rows are `rows.filter(r => r.provider === PROVIDER && r.itemType !== 'BASE_PLAN' && r.providerItemId && isLive(r))`. Use the existing liveness helper the adapter already imports for `findItem`/`hasLiveBasePlan`; do not write a new one.
    - Resolve ALL prices first with `Promise.all`, then make one `updateSubscription` call.
    - `direction === 'up'` → `{proration_behavior: 'always_invoice', payment_behavior: 'error_if_incomplete'}`. `'down'` → `{proration_behavior: 'none'}`.
    - Wrap the Stripe call: `catch (e) { throw asStripeChargeRefusal(e) ?? e }`.
    - Then update `providerPriceId` on every swapped row.
    - Replace the method's doc comment and the `:146-151` inline comment so they describe this behaviour.
  - **`plan-change.service.ts`:** delete the `invoiceStripeProrationsImmediately` block and its import. Delete the util file.

- [ ] **Step 4: Run the tests and see them pass.**
  `npx jest src/billing/providers/stripe src/billing/services/plan-change --silent` → all pass.
  `plan-change.stripe-shape.spec.ts` may assert the removed call. If it does, update it to assert that the call is NOT made, and say so in the commit.

- [ ] **Step 5: Commit.**
  `fix(billing): charge Stripe upgrades now and swap add-on prices with the plan`

### Task 2: Add-ons charge now, all or nothing; decreases never refund

**Files:**
- Modify:
  - `src/stripe/stripe.service.ts:172-330`
  - `src/billing/providers/stripe.adapter.ts` (`purchaseAddon` `:172-260`, `changeAddonQuantity` `:262-287`)
- Test: `src/billing/providers/stripe.adapter.spec.ts`, plus a new `src/stripe/stripe.service.addon.spec.ts` (mock `this.stripe` the way `price-provisioning.spec.ts` does).

**Interfaces:**
- Consumes: `asStripeChargeRefusal` from Task 1.
- Produces (signatures change):
  - `addSubscriptionItem({subscriptionId, priceId, quantity})`: unchanged shape. It always charges now.
  - `updateSubscriptionItem(itemId: string, quantity: number, direction: 'up' | 'down'): Promise<Stripe.SubscriptionItem>`. The third parameter is `direction`, replacing `subscriptionId?`. Check other callers first with `grep -rn "updateSubscriptionItem(" src`.

- [ ] **Step 1: Write the failing tests.**
  - **`stripe.service.addon.spec.ts`:**
    - `addSubscriptionItem` calls `subscriptionItems.create` with `proration_behavior: 'always_invoice'` and `payment_behavior: 'error_if_incomplete'`, and calls neither `invoices.create` nor `invoices.pay`.
    - `updateSubscriptionItem('si_1', 3, 'up')` sends the same pair.
    - `updateSubscriptionItem('si_1', 1, 'down')` sends `proration_behavior: 'none'` and no `payment_behavior`.
    - `deleteSubscriptionItem('si_1')` sends `proration_behavior: 'none'`.
  - **`stripe.adapter.spec.ts`:**
    - **`'raises an add-on as an up change'`:** row `providerQuantity: 2`, `changeAddonQuantity(1,'EXTRA_CHANNEL',3)` → `updateSubscriptionItem` called with `('si_ch', 3, 'up')`.
    - **`'lowers an add-on as a down change'`:** quantity 1 → `'down'`.
    - **`'treats an unknown previous quantity as up'`:** `providerQuantity: null` → `'up'`.
    - **`'writes no row when the add-on charge is refused'`:** `addSubscriptionItem` rejects `{statusCode: 402}` → `BadRequestException` with the fixed message, and no `db.insert`.

- [ ] **Step 2: Run them and see them fail.**
  `npx jest src/stripe/stripe.service.addon src/billing/providers/stripe.adapter --silent` → FAIL.

- [ ] **Step 3: Implement.**
  - Use the Stripe params from the tests.
  - Direction is `quantity > (row.providerQuantity ?? 0) ? 'up' : 'down'`.
  - Wrap both adapter Stripe calls with `asStripeChargeRefusal`.
  - **Before** deleting `invoiceSubscriptionImmediately` and `saveProrationInvoiceToDatabase`, confirm that `handleInvoicePaid` (`webhook.service.ts:571`) records a subscription invoice that has no checkout. Write the finding in the commit body.
    - If it does: delete both methods.
    - If it does not: keep `saveProrationInvoiceToDatabase` and call it from `handleInvoicePaid`'s missing branch.
  - Rewrite the "Subscription Item Methods" comment block (`:160-171`) to match.

- [ ] **Step 4: Run the tests and see them pass.**
  `npx jest src/stripe src/billing --silent` → all pass. Note the total and compare with main.

- [ ] **Step 5: Commit.**
  `fix(billing): charge Stripe add-ons all-or-nothing and stop refunding decreases`

### Task 3: Checkout returns to onboarding; tax behind a flag

**Files:**
- Modify:
  - `src/billing/providers/stripe.adapter.ts:82-114`
  - `src/stripe/stripe.service.ts:91-108`
  - `src/billing/providers/payment-provider.interface.ts:147-152`
- Test: `src/billing/providers/stripe.adapter.spec.ts` (next to `'returns the Stripe checkout url'` at `:295`) and `stripe.service.addon.spec.ts`.

**Interfaces:**
- `createCheckout(userId, planCode, workspaceId, options: { returnTo?: CheckoutReturn } = {})`, the same as `polar.adapter.ts:181-186`.
- `createCheckoutSession(params: {customerId, priceId, successUrl, cancelUrl, metadata, automaticTax: boolean})`.

- [ ] **Step 1: Write the failing tests.**
  - **`'returns to the onboarding plan step when asked'`:**
    - `returnTo: 'onboarding'`;
    - success URL `${FRONTEND_URL}/onboarding/plan?checkout=success&session_id={CHECKOUT_SESSION_ID}`;
    - cancel URL `${FRONTEND_URL}/onboarding/plan?checkout=cancelled`.
  - **`'returns to the workspace plans page by default'`:** the existing URLs are unchanged.
  - **`'leaves tax off unless STRIPE_AUTOMATIC_TAX is exactly true'`:** for env unset, `'TRUE'` and `'1'`, `automaticTax` is false.
  - **`'turns tax on with STRIPE_AUTOMATIC_TAX=true'`:** `automaticTax` is true.
  - **Service, tax on:** the session params include all of:
    - `automatic_tax: {enabled: true}`
    - `billing_address_collection: 'required'`
    - `tax_id_collection: {enabled: true}`
    - `customer_update: {address: 'auto', name: 'auto'}`
  - **Service, tax off:** none of those four keys are present.
  - Restore `process.env` in `afterEach`.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement.**
  - Mirror Polar's `successUrl` shape in a private `returnUrls(workspaceId, returnTo)` that returns `{success, cancel}`.
  - Update the interface comment: Polar and Stripe honour `returnTo`; Lemon Squeezy and Paddle ignore it.

- [ ] **Step 4: Run the tests and see them pass.**
  `npx jest src/billing/providers/stripe src/stripe --silent`.

- [ ] **Step 5: Commit.**
  `fix(billing): Stripe checkout honours returnTo and can collect tax`

### Task 4: A stored customer id from another Stripe mode is replaced, not reused

**Files:**
- Modify: `src/billing/services/customer.service.ts:11-60`
- Test: create `src/billing/services/customer.service.spec.ts`. Mock `db` with the pattern in `src/billing/services/testing/fake-db.ts` if it fits; otherwise use a local chain mock.

**Interfaces:**
- Consumes: `StripeService.getCustomer(id)` (`stripe.service.ts:53`).
- Produces: `getOrCreateStripeCustomer(userId)`, with the same return shape.

- [ ] **Step 1: Write the failing tests.**
  - **`'reuses a stored customer that exists'`:** `getCustomer` resolves `{id:'cus_1'}` → `{stripeCustomerId:'cus_1', isNew:false}`, and `createCustomer` is not called.
  - **`'replaces a stored customer Stripe does not know'`:**
    - `getCustomer` rejects `{code: 'resource_missing'}`;
    - `createCustomer` is called;
    - the existing row is UPDATED (`db.update`), not inserted;
    - returns `isNew: true`.
  - **`'replaces a deleted customer'`:** `getCustomer` resolves `{id:'cus_1', deleted: true}` → the same as above.
  - **`'rethrows any other Stripe error'`:** `{code: 'rate_limit'}` → rejects, with no create and no update.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement.**
  - Split the creation into a private `createAndStore(userId, existingRowId?)`.
  - The stored id is verified only on this path. `getCustomer` is one extra GET per checkout or portal call, which is acceptable.

- [ ] **Step 4: Run the tests and see them pass.** Then run `npx jest src/billing --silent`.

- [ ] **Step 5: Commit.**
  `fix(billing): replace a Stripe customer id the current Stripe account does not know`

### Task 5: Webhook keeps a paused subscription paused; a bad signature returns 400

**Files:**
- Modify:
  - `src/billing/providers/stripe-provider-row.util.ts` (`refreshStripeProviderRowStatus`)
  - `src/billing/services/webhook.service.ts:300-304`
  - `src/billing/billing.controller.ts:520-539`
- Test:
  - `src/billing/providers/stripe-provider-row.util.spec.ts`
  - `src/billing/services/webhook.provider-row.spec.ts`
  - `src/billing/billing.controller.spec.ts`

**Interfaces:**
- Produces: `export function effectiveStripeStatus(sub: Pick<Stripe.Subscription, 'status' | 'pause_collection'>): string`. It returns `'paused'` when `pause_collection` is non-null, and `sub.status` otherwise.

- [ ] **Step 1: Write the failing tests.**
  - **`effectiveStripeStatus`:**
    - `{status:'active', pause_collection:{behavior:'void'}}` → `'paused'`;
    - `{status:'active', pause_collection:null}` → `'active'`;
    - `{status:'past_due', pause_collection:null}` → `'past_due'`.
  - **Webhook `'keeps a paused subscription paused on subscription.updated'`:** `subscriptions` is updated with `status: 'paused'`, and the provider-row refresh also writes `paused`.
  - **Controller `'answers a bad Stripe signature with 400'`:** `constructWebhookEvent` throws → `BadRequestException`, and `handleWebhook` is not called.
  - **Controller `'still 500s when the webhook secret is missing'`:** the `'STRIPE_WEBHOOK_SECRET is not defined'` error is rethrown as-is. A config fault must stay loud.

- [ ] **Step 2: Run them and see them fail.**

- [ ] **Step 3: Implement.**
  - Catch only errors with `type === 'StripeSignatureVerificationError'` and turn them into `BadRequestException('Invalid Stripe signature')`.
  - Use `effectiveStripeStatus` at both status writes.

- [ ] **Step 4: Run the tests and see them pass.**
  `npx jest src/billing src/stripe --silent`.

- [ ] **Step 5: Commit.**
  `fix(billing): keep paused Stripe subscriptions paused and 400 bad webhook signatures`

### Task 6: Cutover runbook and setup doc

**Files:**
- Modify: `STRIPE_CLI_SETUP.md:72-79`
- Create: `docs/billing/stripe-cutover.md`

- [ ] **Step 1:** Replace the event list in `STRIPE_CLI_SETUP.md` with the 15 events the handler switches on. Re-derive them from `webhook.service.ts:112-167`; do not copy this plan's list.

- [ ] **Step 2:** Write `stripe-cutover.md`. It has these sections, each a short checklist with exact values:
  1. **Railway env:**
     - `BILLING_PROVIDER=stripe`
     - live `STRIPE_SECRET_KEY`
     - `STRIPE_WEBHOOK_SECRET`
     - `STRIPE_AUTOMATIC_TAX` (owner's decision)
     - keep every `POLAR_*` variable.
  2. **Stripe Dashboard:**
     - webhook `https://<api-host>/billing/webhooks/stripe` + the 15 events;
     - Customer Portal saved in live mode with plan switching OFF and quantity changes OFF;
     - Billing → "Send emails when a payment needs 3DS" ON (covers renewals, which have no code path);
     - Stripe Tax origin address + registrations, if tax is on;
     - statement descriptor = brand name.
  3. **Prices:**
     - `npx ts-node src/drizzle/seeds/stripe-provision.ts` with the live key + prod `DATABASE_URL`;
     - check `SELECT provider, count(*) FROM provider_prices WHERE provider='stripe' GROUP BY 1` is 0 or current;
     - check every paid row in `plans` and `addon_pricing` has a `price_` id.
  4. **Pre-flip SQL:** every paid subscription has an `is_default` provider row (the query from the audit). Must return 0 rows.
  5. **Smoke test after the flip:** one real upgrade on a test account, refunded after.
  6. **Rollback:** set `BILLING_PROVIDER=polar` again. Accounts that already have Stripe rows stay on Stripe, which is correct.

- [ ] **Step 3: Commit.**
  `docs(billing): Stripe cutover runbook and correct webhook event list`

### Task 7 (frontend): Provider-neutral payment copy

**Files:**
- Modify:
  - `src/features/billing/components/plan-billing/billing-legal-row.tsx:38`
  - `src/features/billing/components/plan-billing/billing-legal-row.test.tsx:42-47`
  - `src/features/onboarding/components/plan-step.tsx:59` (+ its test, if it asserts the line)

- [ ] **Step 1: Update the tests first.**
  - The legal row's test is renamed `'says how payment is handled without naming a processor'`. It expects the html to contain `Payments are processed securely. We never see or store your full card number.` and to contain none of `Paddle`, `Polar` or `Lemon`.
  - `plan-step` expects `Cancel anytime from Billing.` and not `Taxes added at checkout`.

- [ ] **Step 2: Run** `npx vitest run src/features/billing src/features/onboarding` → FAIL.

- [ ] **Step 3: Change the two strings.**
  - Reason: Stripe and Polar customers share this screen, and `no-stripe-copy.test.ts` forbids naming Stripe. The tax line is false while `STRIPE_AUTOMATIC_TAX` is off.

- [ ] **Step 4: Run** `npx vitest run src/features/billing src/features/onboarding` and then `npm run build` → both pass.

- [ ] **Step 5: Commit.**
  `fix(billing): provider-neutral payment copy`

### Task 8: Verify against Stripe test mode, then open the PRs

- [ ] **Step 1: Test-mode check.** Write a scratch script in the session scratchpad, not the repo. It aborts unless `STRIPE_SECRET_KEY` starts with `sk_test_`, and it checks only the prefix; it never prints the key. It runs the real `StripeService` methods against Stripe test mode:
  1. Create a customer with `pm_card_visa` and a BASIC subscription.
  2. Upgrade with `always_invoice` → the latest invoice is `paid`, with amount > 0.
  3. Attach `pm_card_authenticationRequired` as the default card, then upgrade again → 402. Retrieve the subscription: the price is unchanged.
  4. Add an add-on, then lower its quantity → no credit appears on the next invoice preview.

  Delete the test customer at the end. Paste the output in the PR.

- [ ] **Step 2: Whole-suite check.**
  - Backend: `npm run build` and `npx jest --silent`. Totals must match main plus the new tests, with no new failures. Lint counts per changed file must not exceed main.
  - Frontend: Task 7 Step 4.

- [ ] **Step 3: Push and open the PRs.**
  - backend with gh account `Asad00713`, frontend with `asad00712`;
  - push with the one-command credential helper, then verify with `ls-remote`.
  - **Stop for the owner's merge go.**
