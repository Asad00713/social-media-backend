import * as fs from 'fs';
import * as path from 'path';

/**
 * The Polar adapter is actually WIRED, not merely written.
 *
 * A source-level check rather than a Nest container boot, for the reason
 * `paddle.registration.spec.ts` states: `BillingModule` pulls in Stripe,
 * Drizzle, email, notifications and the queue, so booting it here would need a
 * database and a Redis before it could say anything about one registration
 * line.
 *
 * This exists because an adapter that compiles and passes its own tests is
 * still dead code until something calls it — the shape that let
 * `workspacePurge` ship unreachable with its unit tests green. The registry
 * builds its map from `register()` calls in `BillingModule`'s factory, so a
 * missing line there means `adapterFor` throws "No adapter is registered for
 * provider polar" at the first customer who tries to pay, and nothing before
 * that moment would have said so.
 *
 * Polar needs MORE checked here than Paddle did, because it arrived with two
 * extra edges that each fail silently:
 *
 * 1. A **webhook route**. Without `POST billing/webhooks/polar`, checkout
 *    succeeds, the customer is charged, and the plan is never applied — the
 *    worst possible failure, because the money moves and the product does not.
 *    Polar also DISABLES an endpoint after ten consecutive failed events, so a
 *    route that 404s does not merely drop today's events; it switches the
 *    integration off.
 *
 * 2. A **seed entry**. `provider-prices.seed.ts` is what maps our plan codes
 *    onto Polar's product ids. The 15 adapter calls all look correct with a
 *    missing map; they just resolve to `undefined` and fail inside Polar's API.
 */

const BILLING = path.join(__dirname, '..');
const MODULE = path.join(BILLING, 'billing.module.ts');
const CONTROLLER = path.join(BILLING, 'billing.controller.ts');
const SCHEMA = path.join(
  __dirname,
  '..',
  '..',
  'drizzle',
  'schema',
  'billing.schema.ts',
);
const SEED = path.join(
  __dirname,
  '..',
  '..',
  'drizzle',
  'seeds',
  'provider-prices.seed.ts',
);

/**
 * A file's source with comment lines stripped.
 *
 * Load-bearing: an earlier audit on this repo PASSED against a mutation
 * because the name it matched appeared only in the explanatory comment the
 * mutation had just left behind. Stripping comments is what makes a match
 * evidence of code.
 */
function sourceOf(file: string): string {
  const raw = fs.readFileSync(file, 'utf8');
  return raw
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    })
    .join('\n');
}

describe('Polar registration', () => {
  const src = sourceOf(MODULE);
  const controller = sourceOf(CONTROLLER);

  it('finds the module source (the reader is not silently empty)', () => {
    // Guards every other assertion in this file: a path typo would make each
    // `toContain` below fail for the wrong reason, and a stripped-to-nothing
    // read would make a `not.toContain` pass vacuously.
    expect(src.length).toBeGreaterThan(500);
    expect(controller.length).toBeGreaterThan(500);
  });

  it('imports the adapter', () => {
    expect(src).toMatch(/import\s*\{\s*PolarAdapter\s*\}/);
  });

  it('provides the adapter, its client and its webhook service', () => {
    // Without the client in `providers`, Nest cannot construct the adapter and
    // the failure is at boot rather than at a test. The webhook service is in
    // the same list because the CONTROLLER injects it — a missing entry there
    // is a boot-time resolution error, which on Railway reads as a crash loop
    // rather than as a billing problem.
    const providers = src.slice(
      src.indexOf('providers: ['),
      src.indexOf('controllers: ['),
    );
    expect(providers).toContain('PolarClient');
    expect(providers).toContain('PolarAdapter');
    expect(providers).toContain('PolarWebhookService');
  });

  it('REGISTERS the adapter with the registry', () => {
    // The one line that makes every other Polar test matter.
    expect(src).toMatch(/registry\.register\(\s*polar\s*\)/);
  });

  it('injects the adapter into the registration factory', () => {
    // `register(polar)` without `PolarAdapter` in `inject` is a runtime
    // undefined, not a compile error: the factory receives one fewer argument
    // and `polar` is `undefined`, so `registry.register(undefined)` is what
    // actually runs.
    const factory = src.slice(
      src.indexOf('PROVIDER_ADAPTER_REGISTRATION'),
      src.indexOf('@Module('),
    );
    expect(factory).toMatch(/inject:\s*\[[^\]]*PolarAdapter/s);
    expect(factory).toMatch(/polar:\s*PolarAdapter/);
  });

  it('keeps the other three providers registered', () => {
    // A registration edit that dropped one would send those customers'
    // payments nowhere — and Stripe and Lemon Squeezy both have LIVE
    // subscriptions behind them, so this is not hypothetical.
    expect(src).toMatch(/registry\.register\(\s*stripe\s*\)/);
    expect(src).toMatch(/registry\.register\(\s*lemonsqueezy\s*\)/);
    expect(src).toMatch(/registry\.register\(\s*paddle\s*\)/);
  });

  it('registers all FOUR adapters, so none was replaced rather than added', () => {
    // Counted rather than matched individually: the four assertions above
    // would all still pass if a fifth `register()` line shadowed one, and
    // `register()` is last-write-wins on the provider key.
    const calls = src.match(/registry\.register\(/g) ?? [];
    expect(calls).toHaveLength(4);
  });

  it('has polar in PAYMENT_PROVIDERS, so BILLING_PROVIDER accepts it', () => {
    // `configuredProvider()` validates the env var against this list and
    // throws for anything else, so a missing entry makes the provider
    // unselectable however well the adapter works.
    const schema = fs.readFileSync(SCHEMA, 'utf8');
    const list = schema.slice(
      schema.indexOf('PAYMENT_PROVIDERS = ['),
      schema.indexOf('] as const'),
    );
    expect(list).toContain("'polar'");
    expect(list).toContain("'stripe'");
    expect(list).toContain("'lemonsqueezy'");
    expect(list).toContain("'paddle'");
  });

  it('exposes a webhook route for Polar', () => {
    // Checkout can succeed without this and the plan is never applied: the
    // money moves and the product does not. Polar also disables an endpoint
    // after ten consecutive failed events, so a 404 here turns the
    // integration OFF rather than merely dropping one event.
    expect(controller).toMatch(/@Post\(\s*'webhooks\/polar'\s*\)/);
  });

  it('verifies the signature BEFORE parsing the body', () => {
    // Order is the security property. Parsing first means an unverified
    // attacker-supplied body has already been handed to `JSON.parse` and to
    // whatever reads `payload` — and a forged `subscription.revoked` would cut
    // off a paying account.
    const handler = controller.slice(
      controller.indexOf("@Post('webhooks/polar')"),
    );
    const verifyAt = handler.indexOf('verifySignature');
    const parseAt = handler.indexOf('JSON.parse');
    expect(verifyAt).toBeGreaterThan(-1);
    expect(parseAt).toBeGreaterThan(-1);
    expect(verifyAt).toBeLessThan(parseAt);
  });

  it('passes the WHOLE header bag to verification, not one header', () => {
    // Standard Webhooks needs three headers (`webhook-id`,
    // `webhook-timestamp`, `webhook-signature`). An implementation that
    // threaded only the signature through would reject every real delivery,
    // which looks exactly like a wrong secret and would be debugged as one.
    const handler = controller.slice(
      controller.indexOf("@Post('webhooks/polar')"),
    );
    const call = handler.slice(
      handler.indexOf('verifySignature'),
      handler.indexOf('verifySignature') + 240,
    );

    // `req.headers` must be passed WHOLE. Matching the substring alone is not
    // enough and this assertion was rewritten because of it: an
    // implementation that INDEXES the bag — `req.headers['webhook-signature']`
    // — still contains `req.headers`, so the weaker test passed against
    // exactly the bug it was written to catch. Requiring that no `[` follows
    // is what distinguishes handing over the bag from reading one key out of
    // it.
    expect(call).toMatch(/req\.headers(?!\s*\[)/);
    expect(call).not.toMatch(/req\.headers\s*\[/);
  });

  it('rejects a bad signature with 403, not 400', () => {
    // Polar's documented contract for a signature failure. It also keeps a
    // forged body from counting toward the ten-consecutive-failures disable,
    // which a 400 would.
    const handler = controller.slice(
      controller.indexOf("@Post('webhooks/polar')"),
    );
    const guard = handler.slice(0, handler.indexOf('JSON.parse'));
    expect(guard).toContain('ForbiddenException');
  });

  it('reads the event name from the top-level `type` field', () => {
    // Polar puts it at `type`. Paddle uses `event_type` and Lemon Squeezy
    // `meta.event_name`, so three providers spell this three ways and the
    // wrong read yields `undefined` — which dispatches to nothing and returns
    // 200, so Polar records a SUCCESSFUL delivery for an event that did
    // nothing. Silent, and invisible from the Polar dashboard.
    const handler = controller.slice(
      controller.indexOf("@Post('webhooks/polar')"),
    );
    const dispatch = handler.slice(0, handler.indexOf('handleEvent') + 200);
    expect(dispatch).toMatch(/payload\?\.type/);
    expect(dispatch).not.toMatch(/payload\?\.event_type/);
    expect(dispatch).not.toMatch(/meta\?\.event_name/);
  });

  it('seeds Polar product ids, so plan codes resolve to real products', () => {
    // Without this map every adapter call still compiles and still looks
    // right; the product id is just `undefined` and the failure surfaces
    // inside Polar's API as a validation error about a field the caller never
    // knowingly set.
    const seed = fs.readFileSync(SEED, 'utf8');
    expect(seed).toMatch(/export const POLAR_PRICES/);
    expect(seed).toMatch(/polar:\s*\{/);
    expect(seed).toContain('POLAR_PRICES');
  });

  it('seeds a Polar row for every plan and add-on', () => {
    // 15 rows: 3 plans x (the plan itself + 4 add-ons). A short list is the
    // failure mode that matters — the missing SKU is the one nobody buys in
    // testing, and it 500s for the first customer who does.
    const seed = fs.readFileSync(SEED, 'utf8');
    const block = seed.slice(
      seed.indexOf('export const POLAR_PRICES'),
      seed.indexOf(
        'export const',
        seed.indexOf('export const POLAR_PRICES') + 10,
      ),
    );
    const envVars = block.match(/POLAR_PRODUCT_[A-Z_]+/g) ?? [];
    expect(new Set(envVars).size).toBe(15);
  });
});
