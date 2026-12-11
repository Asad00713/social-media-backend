import { config } from 'dotenv';
config({ path: '.env' });

import { db } from '../db';
import { plans, addonPricing } from '../schema';
import { sql, eq } from 'drizzle-orm';
import { PLAN_STORAGE_BYTES } from '../../billing/plan-storage';
import { UNLIMITED } from '../../billing/services/limit-resolver.util';

export async function seedPlans() {
  console.log('Seeding plans...');

  // Insert or update plans (upsert)
  // Note: stripePriceId is NOT updated to preserve existing Stripe integrations
  const planData = [
    {
      code: 'FREE',
      storageBytesPerWorkspace: PLAN_STORAGE_BYTES.FREE,
      name: 'Free Plan',
      basePriceCents: 0,
      channelsPerWorkspace: 3,
      membersPerWorkspace: 1,
      maxWorkspaces: 1,
      // A queue depth, not a volume cap: this counts posts sitting in
      // `scheduled`, and publishing frees the slot. So a Free workspace can
      // publish as much as it likes — it just cannot stack more than 10 ahead
      // per channel. Same model as Buffer's free tier ("10 scheduled posts per
      // channel - refill anytime").
      queuedPostsPerChannel: 10,
      aiTokensPerMonth: 100, // Enough for the first week (about 33) plus a few captions
      features: {
        // Insights history, in days, per plan: FREE 30, BASIC 90, PRO 365,
        // MAX 730 (owner decision 2026-12-11, matching competitors; Buffer's
        // and Metricool's free tiers give 30 days). Read by
        // `getInsightsHistoryDays`, applied by `clampHistory`: clamped
        // silently, never refused.
        // This seed never runs on production. Migration 0105 wrote these
        // numbers there; a change here needs a new migration too, and
        // `plan-insights-history.spec.ts` fails until the two agree.
        insightsHistoryDays: 30,
        basicScheduling: true,
        analytics: false,
        advancedScheduling: false,
        apiAccess: false,
        prioritySupport: false,
        whiteLabel: false,
        aiFeatures: true,
      },
      isActive: true,
    },
    {
      code: 'BASIC',
      storageBytesPerWorkspace: PLAN_STORAGE_BYTES.BASIC,
      name: 'Basic Plan',
      basePriceCents: 1200, // $12.00
      channelsPerWorkspace: 5,
      membersPerWorkspace: 2,
      maxWorkspaces: 1,
      queuedPostsPerChannel: 100,
      aiTokensPerMonth: 10000, // 10k AI tokens per month
      features: {
        // A quarter. See the FREE note for the ladder and where it lives.
        insightsHistoryDays: 90,
        basicScheduling: true,
        analytics: true,
        advancedScheduling: true,
        apiAccess: false,
        prioritySupport: false,
        whiteLabel: false,
        aiFeatures: true,
      },
      isActive: true,
    },
    {
      code: 'PRO',
      storageBytesPerWorkspace: PLAN_STORAGE_BYTES.PRO,
      name: 'Pro Plan',
      basePriceCents: 2900, // $29.00
      channelsPerWorkspace: 8,
      membersPerWorkspace: 5,
      maxWorkspaces: 3,
      queuedPostsPerChannel: UNLIMITED,
      aiTokensPerMonth: 20000, // 20k AI tokens per month
      features: {
        // A year. A ceiling, not a guarantee: nothing purges the snapshot
        // tables, but a channel only holds history from its connect date
        // (plus the last 90 days of posts the connect backfill reads), so a
        // young channel shows less than this until it ages into it.
        insightsHistoryDays: 365,
        basicScheduling: true,
        analytics: true,
        advancedScheduling: true,
        // No inbound API exists — no key table, no auth strategy, no public
        // controller. This was advertising something unbuilt, so it reads
        // false until there is an API to grant.
        apiAccess: false,
        prioritySupport: false,
        whiteLabel: false,
        aiFeatures: true,
      },
      isActive: true,
    },
    {
      code: 'MAX',
      storageBytesPerWorkspace: PLAN_STORAGE_BYTES.MAX,
      name: 'Max Plan',
      basePriceCents: 7900, // $79.00
      channelsPerWorkspace: 50,
      membersPerWorkspace: 25,
      maxWorkspaces: 10,
      queuedPostsPerChannel: UNLIMITED,
      aiTokensPerMonth: 50000, // 50k AI tokens per month
      features: {
        // Two years, like Buffer's paid tiers. A ceiling, as on PRO: history
        // starts at the channel's connect date.
        insightsHistoryDays: 730,
        basicScheduling: true,
        analytics: true,
        advancedScheduling: true,
        // See the PRO note: there is no API to grant yet.
        apiAccess: false,
        prioritySupport: true,
        // Nothing implements white-label — no custom domain, no logo
        // override, no email branding. False until it exists.
        whiteLabel: false,
        aiFeatures: true,
      },
      isActive: true,
    },
  ];

  await db
    .insert(plans)
    .values(planData)
    .onConflictDoUpdate({
      target: plans.code,
      set: {
        name: sql`excluded.name`,
        basePriceCents: sql`excluded.base_price_cents`,
        channelsPerWorkspace: sql`excluded.channels_per_workspace`,
        membersPerWorkspace: sql`excluded.members_per_workspace`,
        maxWorkspaces: sql`excluded.max_workspaces`,
        // Was missing: every plan row therefore kept the column default (-1,
        // unlimited) however the seed changed, so the queue cap that
        // post-queue.service.ts already enforces never actually applied to
        // anyone. A value in `planData` alone does not reach an existing row.
        queuedPostsPerChannel: sql`excluded.queued_posts_per_channel`,
        aiTokensPerMonth: sql`excluded.ai_tokens_per_month`,
        storageBytesPerWorkspace: sql`excluded.storage_bytes_per_workspace`,
        features: sql`excluded.features`,
        isActive: sql`excluded.is_active`,
        updatedAt: new Date(),
        // NOTE: stripePriceId is NOT included to preserve existing Stripe prices
      },
    });

  console.log('Plans seeded successfully!');
}

export async function seedAddonPricing() {
  console.log('Seeding addon pricing...');

  // One-time cleanup: older seeds used 'AI_TOKENS'; the canonical addon type is
  // 'EXTRA_AI_TOKENS' (matches AddonService + the frontend AddonType). Remove the
  // stale rows so they don't linger alongside the corrected ones.
  await db.delete(addonPricing).where(eq(addonPricing.addonType, 'AI_TOKENS'));

  // Insert addon pricing per paid plan
  await db
    .insert(addonPricing)
    .values([
      // BASIC Plan Add-ons (mirror PRO pricing)
      {
        planCode: 'BASIC',
        addonType: 'EXTRA_CHANNEL',
        pricePerUnitCents: 500, // $5.00
        stripePriceId: '', // Will be set after creating in Stripe
        minQuantity: 1,
        maxQuantity: null,
        isActive: true,
      },
      {
        planCode: 'BASIC',
        addonType: 'EXTRA_MEMBER',
        pricePerUnitCents: 300, // $3.00
        stripePriceId: '', // Will be set after creating in Stripe
        minQuantity: 1,
        maxQuantity: null,
        isActive: true,
      },
      {
        planCode: 'BASIC',
        addonType: 'EXTRA_WORKSPACE',
        pricePerUnitCents: 800, // $8.00
        stripePriceId: '', // Will be set after creating in Stripe
        minQuantity: 1,
        maxQuantity: null,
        isActive: true,
      },
      {
        planCode: 'BASIC',
        addonType: 'EXTRA_AI_TOKENS', // 5k extra AI tokens pack
        pricePerUnitCents: 500, // $5.00 per 5k tokens
        unitsPerQuantity: 5000, // 1 purchased qty = 5k tokens
        stripePriceId: '', // Will be set after creating in Stripe
        minQuantity: 1,
        maxQuantity: null, // Unlimited purchases allowed
        isActive: true,
      },
      // PRO Plan Add-ons
      {
        planCode: 'PRO',
        addonType: 'EXTRA_CHANNEL',
        pricePerUnitCents: 500, // $5.00
        stripePriceId: '', // Will be set after creating in Stripe
        minQuantity: 1,
        maxQuantity: null,
        isActive: true,
      },
      {
        planCode: 'PRO',
        addonType: 'EXTRA_MEMBER',
        pricePerUnitCents: 300, // $3.00
        stripePriceId: '', // Will be set after creating in Stripe
        minQuantity: 1,
        maxQuantity: null,
        isActive: true,
      },
      {
        planCode: 'PRO',
        addonType: 'EXTRA_WORKSPACE',
        pricePerUnitCents: 800, // $8.00
        stripePriceId: '', // Will be set after creating in Stripe
        minQuantity: 1,
        maxQuantity: null,
        isActive: true,
      },
      {
        planCode: 'PRO',
        addonType: 'EXTRA_AI_TOKENS', // 5k extra AI tokens pack
        pricePerUnitCents: 500, // $5.00 per 5k tokens
        unitsPerQuantity: 5000, // 1 purchased qty = 5k tokens
        stripePriceId: '', // Will be set after creating in Stripe
        minQuantity: 1,
        maxQuantity: null, // Unlimited purchases allowed
        isActive: true,
      },
      // MAX Plan Add-ons
      {
        planCode: 'MAX',
        addonType: 'EXTRA_CHANNEL',
        pricePerUnitCents: 300, // $3.00
        stripePriceId: '', // Will be set after creating in Stripe
        minQuantity: 1,
        maxQuantity: null,
        isActive: true,
      },
      {
        planCode: 'MAX',
        addonType: 'EXTRA_MEMBER',
        pricePerUnitCents: 200, // $2.00
        stripePriceId: '', // Will be set after creating in Stripe
        minQuantity: 1,
        maxQuantity: null,
        isActive: true,
      },
      {
        planCode: 'MAX',
        addonType: 'EXTRA_WORKSPACE',
        pricePerUnitCents: 500, // $5.00
        stripePriceId: '', // Will be set after creating in Stripe
        minQuantity: 1,
        maxQuantity: null,
        isActive: true,
      },
      {
        planCode: 'MAX',
        addonType: 'EXTRA_AI_TOKENS', // 5k extra AI tokens pack (discounted for MAX)
        pricePerUnitCents: 400, // $4.00 per 5k tokens (discounted)
        unitsPerQuantity: 5000, // 1 purchased qty = 5k tokens
        stripePriceId: '', // Will be set after creating in Stripe
        minQuantity: 1,
        maxQuantity: null, // Unlimited purchases allowed
        isActive: true,
      },
    ])
    .onConflictDoNothing();

  // Self-heal: keep AI-token pack size in sync (one pack = 5k tokens) for
  // rows that predate this value. Drives usage-limit math and the UI label.
  // Idempotent.
  await db
    .update(addonPricing)
    .set({ unitsPerQuantity: 5000 })
    .where(eq(addonPricing.addonType, 'EXTRA_AI_TOKENS'));

  console.log('Addon pricing seeded successfully!');
}

// Main seed function
export async function seedBillingData() {
  try {
    await seedPlans();
    await seedAddonPricing();
    console.log('All billing data seeded successfully!');
  } catch (error) {
    console.error('Error seeding billing data:', error);
    throw error;
  }
}

// Run if executed directly
if (require.main === module) {
  seedBillingData()
    .then(() => {
      console.log('Seed completed!');
      process.exit(0);
    })
    .catch((error) => {
      console.error('Seed failed:', error);
      process.exit(1);
    });
}
