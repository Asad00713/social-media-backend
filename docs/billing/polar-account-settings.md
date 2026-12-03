# Polar account settings Schedura depends on

Two org-level settings decide whether billing works at all. Neither lives in
this repo, neither is readable without an org token, and the add-on one is
**off by default** — so a correct deploy against a default Polar organization
still cannot sell an add-on.

Verified 2026-12-03 against the sandbox org (`sandbox-api.polar.sh`,
org `fc2db13b-3b28-4a89-9c4a-0177865fc8ef`) by reading and flipping the real
values through the API.

## 1. `allow_multiple_subscriptions` — REQUIRED for add-ons

**Dashboard:** Settings → Subscriptions → "Allow multiple subscriptions"
**API:** `subscription_settings.allow_multiple_subscriptions` on the
organization (`GET`/`PATCH /v1/organizations/{id}`)
**Polar's default: `false`.**

### Why it matters here

At Polar every product is its own subscription — `polar.adapter.ts` says so in
`purchaseAddon`: *"An add-on IS a whole subscription here"*. An account on PRO
that buys an extra channel therefore needs a SECOND active subscription.

With the setting `false`, Polar refuses exactly that. What it looks like:

- `POST /v1/checkouts/` still returns **201** with the right product, units
  and amount — nothing in the API response says anything is wrong;
- the hosted checkout page renders normally, but shows
  **"You already have an active subscription."**;
- clicking *Subscribe now* does nothing. The checkout stays `status: "open"`
  and no subscription is created.

So the failure is silent on our side: the adapter returns a checkout URL, the
customer sees a dead button, and no webhook ever arrives.

### Proof

Same payload, same customer, same product — only the org setting changed:

| `allow_multiple_subscriptions` | Checkout | Result |
|---|---|---|
| `false` | 201, page renders | "You already have an active subscription."; `Subscribe now` inert; checkout stuck `open` |
| `true`  | 201, page renders | Subscribe succeeds → subscription `active`, `Extra channel (Pro)`, `units: 2`, $10.00, alongside the live `Pro` base plan |

The sandbox org was restored to `false` after the test, so it still reproduces.

### Action required before Polar goes live

Turn it **on** for the production organization. Nothing in the code can
substitute for it, and no test in this repo can catch it — `grep -rn
"allow_multiple_subscriptions" src/` returns nothing, by design: it is not
our setting to manage.

The alternative Polar documents — modelling extra capacity as units on a
single unit-based price of the base product — is a different billing model
from the one all four provider adapters implement, and would not be a
Polar-only change.

## 2. `proration_behavior` — we never rely on the default

**API:** `subscription_settings.proration_behavior`. Sandbox value: `prorate`.

Not a blocker, and deliberately so: `polar.adapter.ts` sends
`proration_behavior` explicitly on every call that can bill
(`PRORATION_UP = 'invoice'`, `PRORATION_DOWN = 'next_period'`). The field is
optional at Polar and falls back to this org setting when omitted — a
dashboard toggle outside this repo that would silently change how real
customers are billed mid-cycle. `polar.adapter.spec.ts` asserts the field is
always present for that reason.

Leave it at whatever it is; just never stop sending the field.

## Related provider behaviour worth knowing

Both confirmed against the sandbox API on 2026-12-03, and both are the reason
`changePlan` and the webhook were changed in this branch:

- **A downgrade is DEFERRED, not applied.** `PATCH /v1/subscriptions/{id}`
  with `{product_id, proration_behavior: 'next_period'}` returns 200, keeps
  billing the OLD product, and records the swap as
  `pending_update: {applies_at, product_id}` at the period end. The same holds
  for a unit decrease, recorded as `pending_update.units`.
- **`units` is the provider's own quantity record** and is null for every
  non-unit subscription, the base plan included.
