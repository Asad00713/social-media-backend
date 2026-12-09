import {
  pgTable,
  uuid,
  text,
  timestamp,
  varchar,
  integer,
  boolean,
  jsonb,
  bigserial,
  bigint,
  date,
  unique,
  uniqueIndex,
  index,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import { users } from './users.schema';
import { workspace } from './workspace.schema';

// 1. Stripe Customers - Links users to Stripe customers
export const stripeCustomers = pgTable('stripe_customers', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: 'cascade' }),
  stripeCustomerId: varchar('stripe_customer_id', { length: 255 })
    .notNull()
    .unique(),
  email: varchar('email', { length: 255 }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 2. Plans - Defines available subscription plans
export const plans = pgTable('plans', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  code: varchar('code', { length: 20 }).notNull().unique(),
  name: varchar('name', { length: 100 }).notNull(),
  basePriceCents: integer('base_price_cents').notNull(),
  stripePriceId: varchar('stripe_price_id', { length: 255 }),
  channelsPerWorkspace: integer('channels_per_workspace').notNull(),
  membersPerWorkspace: integer('members_per_workspace').notNull(),
  maxWorkspaces: integer('max_workspaces').notNull(),
  // -1 = unlimited. Caps posts sitting in `scheduled` status per channel;
  // publishing frees the slot, so there is no counter to reset.
  queuedPostsPerChannel: integer('queued_posts_per_channel')
    .notNull()
    .default(-1),
  aiTokensPerMonth: integer('ai_tokens_per_month').default(0).notNull(), // 0=no AI, 2000=pro, 5000=max
  // Library storage per workspace, bytes (PLAN_STORAGE_BYTES; set by 0054).
  storageBytesPerWorkspace: bigint('storage_bytes_per_workspace', {
    mode: 'number',
  })
    .default(524288000)
    .notNull(),
  features: jsonb('features'),
  isActive: boolean('is_active').default(true).notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 3. Add-on Pricing - Defines pricing for add-ons per plan
export const addonPricing = pgTable(
  'addon_pricing',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    planCode: varchar('plan_code', { length: 20 })
      .notNull()
      .references(() => plans.code, { onDelete: 'cascade' }),
    addonType: varchar('addon_type', { length: 30 }).notNull(), // EXTRA_CHANNEL, EXTRA_MEMBER, EXTRA_WORKSPACE
    pricePerUnitCents: integer('price_per_unit_cents').notNull(),
    // How many units of the underlying resource ONE purchased quantity grants.
    // 1 for seats/channels/workspaces; for EXTRA_AI_TOKENS one pack = 5k tokens.
    // Drives both the usage-limit math and the "X tokens / $price" UI label.
    unitsPerQuantity: integer('units_per_quantity').default(1).notNull(),
    stripePriceId: varchar('stripe_price_id', { length: 255 }).notNull(),
    minQuantity: integer('min_quantity').default(1),
    maxQuantity: integer('max_quantity'), // NULL = unlimited
    isActive: boolean('is_active').default(true).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => {
    return {
      uniquePlanAddon: unique().on(table.planCode, table.addonType),
    };
  },
);

// 4. Subscriptions - Per-user (account) subscriptions
export const subscriptions = pgTable('subscriptions', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: 'cascade' }),
  stripeCustomerId: varchar('stripe_customer_id', { length: 255 }),
  stripeSubscriptionId: varchar('stripe_subscription_id', {
    length: 255,
  }).unique(),
  planCode: varchar('plan_code', { length: 20 })
    .notNull()
    .references(() => plans.code),
  status: varchar('status', { length: 20 }).notNull(), // active, past_due, canceled, trialing
  currentPeriodStart: timestamp('current_period_start'),
  currentPeriodEnd: timestamp('current_period_end'),
  trialEnd: timestamp('trial_end'),
  cancelAtPeriodEnd: boolean('cancel_at_period_end').default(false).notNull(),
  canceledAt: timestamp('canceled_at'),
  // Pending downgrade: industry standard is to defer downgrades (and cancels)
  // to the end of the paid period the customer already paid for. When set, the
  // workspace keeps its CURRENT plan + limits until `scheduledChangeAt`; the
  // webhook then flips it to `scheduledPlanCode`. Null = no pending change.
  scheduledPlanCode: varchar('scheduled_plan_code', { length: 20 }),
  scheduledChangeAt: timestamp('scheduled_change_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 5. Subscription Items - Tracks base plan + all add-ons
export const subscriptionItems = pgTable(
  'subscription_items',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    subscriptionId: integer('subscription_id')
      .notNull()
      .references(() => subscriptions.id, { onDelete: 'cascade' }),
    stripeSubscriptionItemId: varchar('stripe_subscription_item_id', {
      length: 255,
    }).unique(),
    itemType: varchar('item_type', { length: 30 }).notNull(), // BASE_PLAN, EXTRA_CHANNEL, EXTRA_MEMBER, EXTRA_WORKSPACE
    stripePriceId: varchar('stripe_price_id', { length: 255 }).notNull(),
    quantity: integer('quantity').default(1).notNull(),
    unitPriceCents: integer('unit_price_cents').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => {
    return {
      uniqueSubscriptionItem: unique().on(table.subscriptionId, table.itemType),
    };
  },
);

/**
 * What a payment provider holds on its side, for one of our subscriptions.
 *
 * WHY THIS TABLE EXISTS
 *
 * `subscriptions` is OUR model: one row per account, one plan, one status.
 * That shape does not survive contact with every provider. A Lemon Squeezy
 * subscription holds exactly ONE product variant — there is no
 * `POST /v1/subscription-items`, and checkout takes a single variant — so an
 * account on the Pro plan with three add-ons is FIVE Lemon Squeezy
 * subscriptions, each with its own renewal date and invoice. On Stripe the
 * same account is one subscription with four items.
 *
 * The alternative was to reshape `subscriptions` into one-row-per-provider-
 * subscription. That would push a Lemon Squeezy API limitation into every
 * query in the app: `mrrOf()` sums each row's items and falls back to
 * `plans.base_price_cents`, so an account with three add-ons would report four
 * times its revenue; `payingAccounts` counts subscription rows, so it would
 * count that account four times; the plan-mix grouping would attribute an
 * add-on's `plan_code` as if it were a tier. Twelve read paths take
 * `LIMIT 1`/`findFirst` and would silently return whichever row came back
 * first — a wrong entitlement with no error.
 *
 * So the provider's shape lives here instead, and our model stays ours. This
 * is what Lago (`payment_provider_customers`), Medusa (`AccountHolder`),
 * Saleor (`pspReference`) and Kill Bill all converged on independently: the
 * domain table carries no provider columns, and a satellite row carries
 * `(provider, external id, opaque payload)`.
 *
 * ENTITLEMENT vs BILLING
 *
 * `subscription_items.quantity` is the ENTITLEMENT — what the customer may
 * use, and the only number guards may read. `providerQuantity` here is the
 * BILLING figure — what the provider last told us it is charging for. They
 * are equal most of the time and legitimately diverge in between: reduce an
 * add-on mid-cycle and the provider's quantity drops at the renewal boundary
 * while the entitlement should hold until the period the customer paid for
 * actually ends. One column cannot hold both facts. Kill Bill separates these
 * for the same reason.
 */
export const providerSubscriptions = pgTable(
  'provider_subscriptions',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    subscriptionId: integer('subscription_id')
      .notNull()
      .references(() => subscriptions.id, { onDelete: 'cascade' }),
    /** One of `PAYMENT_PROVIDERS`. A plain column, not an enum: adding a
     * provider must not require a migration. */
    provider: varchar('provider', { length: 20 }).notNull(),
    /**
     * Which part of our subscription this provider record pays for:
     * BASE_PLAN, EXTRA_CHANNEL, EXTRA_MEMBER, EXTRA_WORKSPACE, EXTRA_AI_TOKENS.
     * Matches `subscription_items.item_type`.
     *
     * Stored, never inferred. A webhook arrives with a provider id and must be
     * able to say what it concerns by reading a column — deriving "is this the
     * base plan?" from a variant/price map at webhook time breaks silently the
     * first time the catalogue changes.
     */
    itemType: varchar('item_type', { length: 30 }).notNull(),
    /** The provider's subscription id (Stripe `sub_...`, Lemon Squeezy id). */
    providerSubscriptionId: varchar('provider_subscription_id', {
      length: 255,
    }),
    /** The provider's customer id (Stripe `cus_...`, Lemon Squeezy customer). */
    providerCustomerId: varchar('provider_customer_id', { length: 255 }),
    /**
     * The line item within the provider subscription. Stripe: `si_...`.
     * Lemon Squeezy: `first_subscription_item.id` — REQUIRED there, because
     * quantity updates are keyed on the item, not the subscription.
     */
    providerItemId: varchar('provider_item_id', { length: 255 }),
    /** Stripe price id, or Lemon Squeezy variant id. What was actually sold. */
    providerPriceId: varchar('provider_price_id', { length: 255 }),
    /** BILLING quantity. Never read this to decide access — see the note above. */
    providerQuantity: integer('provider_quantity').default(1).notNull(),
    unitPriceCents: integer('unit_price_cents'),
    /** The provider's own status string, unmapped. Kept raw on purpose: Lemon
     * Squeezy's `cancelled` means access CONTINUES until `ends_at` and only
     * `expired` revokes, which is the opposite of what the word implies. The
     * mapping to our status belongs in the adapter, not in the column. */
    providerStatus: varchar('provider_status', { length: 30 }),
    /** When this provider record stops billing. Lemon Squeezy `ends_at`. */
    endsAt: timestamp('ends_at'),
    renewsAt: timestamp('renews_at'),
    /**
     * The provider currently in charge of this account. Exactly one row per
     * subscription may be true (enforced by a partial unique index below).
     *
     * This is the Lemon Squeezy -> Stripe cutover mechanism. Migration happens
     * per account at ITS OWN renewal date, not in one window, so both
     * providers are live at once for a whole billing cycle: new signups go to
     * Stripe while existing customers finish their Lemon Squeezy period. The
     * flag moves; no row is destroyed and no migration runs.
     */
    isDefault: boolean('is_default').default(false).notNull(),
    /** Whatever else the provider returned. An escape hatch so a provider
     * quirk never forces a migration. */
    data: jsonb('data'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => {
    return {
      // One provider record per (subscription, provider, item type). An
      // account can hold a Lemon Squeezy EXTRA_CHANNEL and a Stripe
      // EXTRA_CHANNEL at once — that is the cutover window, not a bug.
      uniqueProviderItem: unique().on(
        table.subscriptionId,
        table.provider,
        table.itemType,
      ),
      // Webhooks arrive knowing only the provider's id, so this is the hot
      // lookup path. Scoped by provider because ids from two providers can
      // collide in principle.
      providerLookup: index('provider_subscriptions_lookup_idx').on(
        table.provider,
        table.providerSubscriptionId,
      ),
      // At most one default provider per subscription. Partial, so the many
      // non-default rows do not contend.
      oneDefaultPerSubscription: uniqueIndex(
        'provider_subscriptions_one_default_idx',
      )
        .on(table.subscriptionId)
        .where(sql`is_default`),
    };
  },
);

/**
 * What a plan or add-on is called at each payment provider.
 *
 * `plans.stripe_price_id` and `addon_pricing.stripe_price_id` name Stripe
 * specifically, and the latter is NOT NULL — so they cannot answer "what is
 * the Pro plan at Lemon Squeezy?". Adding a `lemonsqueezy_variant_id` beside
 * each would repeat the problem for the provider after that.
 *
 * `providerRef` holds a Stripe price id (`price_...`) or a Lemon Squeezy
 * variant id, whichever this provider uses to name the thing being sold.
 */
export const providerPrices = pgTable(
  'provider_prices',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    provider: varchar('provider', { length: 20 }).notNull(),
    /** Plan code (FREE/BASIC/PRO/MAX) for a plan, or NULL for an add-on. */
    planCode: varchar('plan_code', { length: 20 }),
    /** BASE_PLAN, or an add-on type. Mirrors provider_subscriptions.item_type. */
    itemType: varchar('item_type', { length: 30 }).notNull(),
    /** Stripe price id, or Lemon Squeezy variant id. */
    providerRef: varchar('provider_ref', { length: 255 }).notNull(),
    isActive: boolean('is_active').default(true).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => {
    return {
      uniqueProviderPrice: unique().on(
        table.provider,
        table.planCode,
        table.itemType,
      ),
    };
  },
);

// 6. Workspace Usage - Real-time usage tracking for enforcement
export const workspaceUsage = pgTable('workspace_usage', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .unique()
    .references(() => workspace.id, { onDelete: 'cascade' }),
  channelsCount: integer('channels_count').default(0).notNull(),
  channelsLimit: integer('channels_limit').notNull(),
  extraChannelsPurchased: integer('extra_channels_purchased')
    .default(0)
    .notNull(),
  membersCount: integer('members_count').default(0).notNull(),
  membersLimit: integer('members_limit').notNull(),
  extraMembersPurchased: integer('extra_members_purchased')
    .default(0)
    .notNull(),
  // AI Token tracking
  aiTokensUsedThisMonth: integer('ai_tokens_used_this_month')
    .default(0)
    .notNull(),
  aiTokensLimit: integer('ai_tokens_limit').default(0).notNull(), // From plan
  extraAiTokensPurchased: integer('extra_ai_tokens_purchased')
    .default(0)
    .notNull(), // From add-on packs
  aiTokensResetDate: timestamp('ai_tokens_reset_date'),
  /**
   * Credits charged on `aiTokensDay` (a UTC date), migration 0103. Bumped in
   * the SAME atomic UPDATE as `aiTokensUsedThisMonth`, by the only two writers
   * of that counter, so the two can never drift apart. A row whose
   * `aiTokensDay` is not today has spent 0 today — no reset job; see
   * `src/ai-usage/daily-cap.ts`.
   */
  aiTokensUsedToday: integer('ai_tokens_used_today').default(0).notNull(),
  aiTokensDay: date('ai_tokens_day', { mode: 'string' }),
  // Library storage: the plan's bytes plus bought add-on bytes.
  storageBytesLimit: bigint('storage_bytes_limit', { mode: 'number' })
    .default(524288000)
    .notNull(),
  extraStoragePurchased: bigint('extra_storage_purchased', { mode: 'number' })
    .default(0)
    .notNull(),
  lastCalculatedAt: timestamp('last_calculated_at').defaultNow(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 7. Usage Events - Audit trail of all usage changes
export const usageEvents = pgTable('usage_events', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspace.id, { onDelete: 'cascade' }),
  eventType: varchar('event_type', { length: 50 }).notNull(), // CHANNEL_ADDED, CHANNEL_REMOVED, MEMBER_ADDED, etc.
  resourceType: varchar('resource_type', { length: 30 }).notNull(), // CHANNEL, MEMBER
  resourceId: uuid('resource_id'),
  quantityBefore: integer('quantity_before').notNull(),
  quantityAfter: integer('quantity_after').notNull(),
  quantityDelta: integer('quantity_delta').notNull(),
  // SET NULL (0095): the event outlives the account that caused it.
  triggeredByUserId: uuid('triggered_by_user_id').references(() => users.id, {
    onDelete: 'set null',
  }),
  metadata: jsonb('metadata'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 8. AI Usage Log - Detailed tracking of AI operations (who, where, when, how much)
export const aiUsageLog = pgTable('ai_usage_log', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  workspaceId: uuid('workspace_id')
    .notNull()
    .references(() => workspace.id, { onDelete: 'cascade' }),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  operation: varchar('operation', { length: 50 }).notNull(), // generate_post, generate_caption, etc.
  tokensUsed: integer('tokens_used').notNull(),
  platform: varchar('platform', { length: 30 }), // twitter, linkedin, etc.
  inputSummary: text('input_summary'), // Brief description of input for context
  outputLength: integer('output_length'), // Characters generated
  success: boolean('success').default(true).notNull(),
  errorMessage: text('error_message'),
  // Optional: Track actual API tokens for cost analysis
  apiInputTokens: integer('api_input_tokens'),
  apiOutputTokens: integer('api_output_tokens'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 9. Invoices - Mirror of Stripe invoices
export const invoices = pgTable('invoices', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  subscriptionId: integer('subscription_id').references(
    () => subscriptions.id,
    { onDelete: 'set null' },
  ),
  stripeInvoiceId: varchar('stripe_invoice_id', { length: 255 })
    .notNull()
    .unique(),
  subtotalCents: integer('subtotal_cents').notNull(),
  taxCents: integer('tax_cents').default(0).notNull(),
  totalCents: integer('total_cents').notNull(),
  amountPaidCents: integer('amount_paid_cents').default(0).notNull(),
  amountDueCents: integer('amount_due_cents').default(0).notNull(),
  currency: varchar('currency', { length: 10 }).default('usd').notNull(),
  status: varchar('status', { length: 20 }).notNull(), // draft, open, paid, void, uncollectible
  periodStart: timestamp('period_start'),
  periodEnd: timestamp('period_end'),
  paidAt: timestamp('paid_at'),
  nextPaymentAttempt: timestamp('next_payment_attempt'),
  invoicePdfUrl: text('invoice_pdf_url'),
  hostedInvoiceUrl: text('hosted_invoice_url'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 9. Invoice Line Items - Breakdown of what user is paying for
export const invoiceLineItems = pgTable('invoice_line_items', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  invoiceId: integer('invoice_id')
    .notNull()
    .references(() => invoices.id, { onDelete: 'cascade' }),
  stripeLineItemId: varchar('stripe_line_item_id', { length: 255 }),
  description: text('description').notNull(),
  itemType: varchar('item_type', { length: 30 }),
  quantity: integer('quantity').default(1).notNull(),
  unitPriceCents: integer('unit_price_cents').notNull(),
  totalCents: integer('total_cents').notNull(),
  periodStart: timestamp('period_start'),
  periodEnd: timestamp('period_end'),
  isProration: boolean('is_proration').default(false).notNull(),
  prorationDetails: jsonb('proration_details'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 10. Billing Events - Stripe webhook event log
export const billingEvents = pgTable('billing_events', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  stripeEventId: varchar('stripe_event_id', { length: 255 }).notNull().unique(),
  eventType: varchar('event_type', { length: 100 }).notNull(),
  subscriptionId: integer('subscription_id').references(() => subscriptions.id),
  payload: jsonb('payload').notNull(),
  processed: boolean('processed').default(false).notNull(),
  processedAt: timestamp('processed_at'),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 11. Subscription Changes - Log of all subscription modifications
export const subscriptionChanges = pgTable('subscription_changes', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  subscriptionId: integer('subscription_id')
    .notNull()
    .references(() => subscriptions.id, { onDelete: 'cascade' }),
  changeType: varchar('change_type', { length: 50 }).notNull(), // PLAN_UPGRADED, ADDON_ADDED, etc.
  oldValue: jsonb('old_value'),
  newValue: jsonb('new_value'),
  prorationAmountCents: integer('proration_amount_cents'),
  effectiveDate: timestamp('effective_date').defaultNow().notNull(),
  // SET NULL (0095): the change log outlives the account that made it.
  changedByUserId: uuid('changed_by_user_id').references(() => users.id, {
    onDelete: 'set null',
  }),
  reason: text('reason'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 12. Payment Methods - User payment methods
export const paymentMethods = pgTable('payment_methods', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  stripeCustomerId: varchar('stripe_customer_id', { length: 255 }).notNull(),
  stripePaymentMethodId: varchar('stripe_payment_method_id', { length: 255 })
    .notNull()
    .unique(),
  type: varchar('type', { length: 20 }).notNull(), // card, bank_account
  isDefault: boolean('is_default').default(false).notNull(),
  cardBrand: varchar('card_brand', { length: 20 }),
  cardLast4: varchar('card_last4', { length: 4 }),
  cardExpMonth: integer('card_exp_month'),
  cardExpYear: integer('card_exp_year'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 13. Failed Payments - Track payment failures and restrictions
export const failedPayments = pgTable('failed_payments', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  subscriptionId: integer('subscription_id')
    .notNull()
    .references(() => subscriptions.id, { onDelete: 'cascade' }),
  invoiceId: integer('invoice_id').references(() => invoices.id, {
    onDelete: 'set null',
  }),
  /**
   * The Stripe event that recorded this failure (migration 0089).
   *
   * The row's identity, so a redelivery cannot append a second one. It has to
   * have one: the dunning gate counts ROWS (`unresolvedFailures.length >=
   * MAX_FAILED_ATTEMPTS`), so a duplicate restricts an account a full failure
   * early - and the webhook gate now releases its claim when a handler throws,
   * precisely so that Stripe WILL retry.
   *
   * Nullable for the rows written before 0089, and the unique index is PARTIAL
   * for the same reason: under a plain unique index every NULL is distinct in
   * Postgres, which would permit exactly the duplicates this is meant to stop.
   */
  stripeEventId: varchar('stripe_event_id', { length: 255 }),
  failureReason: text('failure_reason'),
  attemptCount: integer('attempt_count').default(1).notNull(),
  userNotified: boolean('user_notified').default(false).notNull(),
  featuresRestricted: boolean('features_restricted').default(false).notNull(),
  restrictionDate: timestamp('restriction_date'),
  resolved: boolean('resolved').default(false).notNull(),
  resolvedAt: timestamp('resolved_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Relations
export const stripeCustomersRelations = relations(
  stripeCustomers,
  ({ one }) => ({
    user: one(users, {
      fields: [stripeCustomers.userId],
      references: [users.id],
    }),
  }),
);

export const subscriptionsRelations = relations(
  subscriptions,
  ({ one, many }) => ({
    user: one(users, {
      fields: [subscriptions.userId],
      references: [users.id],
    }),
    plan: one(plans, {
      fields: [subscriptions.planCode],
      references: [plans.code],
    }),
    subscriptionItems: many(subscriptionItems),
    providerSubscriptions: many(providerSubscriptions),
    invoices: many(invoices),
    subscriptionChanges: many(subscriptionChanges),
    failedPayments: many(failedPayments),
  }),
);

export const subscriptionItemsRelations = relations(
  subscriptionItems,
  ({ one }) => ({
    subscription: one(subscriptions, {
      fields: [subscriptionItems.subscriptionId],
      references: [subscriptions.id],
    }),
  }),
);

export const providerSubscriptionsRelations = relations(
  providerSubscriptions,
  ({ one }) => ({
    subscription: one(subscriptions, {
      fields: [providerSubscriptions.subscriptionId],
      references: [subscriptions.id],
    }),
  }),
);

export const workspaceUsageRelations = relations(workspaceUsage, ({ one }) => ({
  workspace: one(workspace, {
    fields: [workspaceUsage.workspaceId],
    references: [workspace.id],
  }),
}));

export const usageEventsRelations = relations(usageEvents, ({ one }) => ({
  workspace: one(workspace, {
    fields: [usageEvents.workspaceId],
    references: [workspace.id],
  }),
  triggeredByUser: one(users, {
    fields: [usageEvents.triggeredByUserId],
    references: [users.id],
  }),
}));

export const aiUsageLogRelations = relations(aiUsageLog, ({ one }) => ({
  workspace: one(workspace, {
    fields: [aiUsageLog.workspaceId],
    references: [workspace.id],
  }),
  user: one(users, {
    fields: [aiUsageLog.userId],
    references: [users.id],
  }),
}));

export const invoicesRelations = relations(invoices, ({ one, many }) => ({
  subscription: one(subscriptions, {
    fields: [invoices.subscriptionId],
    references: [subscriptions.id],
  }),
  lineItems: many(invoiceLineItems),
}));

export const invoiceLineItemsRelations = relations(
  invoiceLineItems,
  ({ one }) => ({
    invoice: one(invoices, {
      fields: [invoiceLineItems.invoiceId],
      references: [invoices.id],
    }),
  }),
);

export const plansRelations = relations(plans, ({ many }) => ({
  subscriptions: many(subscriptions),
  addonPricing: many(addonPricing),
}));

export const addonPricingRelations = relations(addonPricing, ({ one }) => ({
  plan: one(plans, {
    fields: [addonPricing.planCode],
    references: [plans.code],
  }),
}));

export const billingEventsRelations = relations(billingEvents, ({ one }) => ({
  subscription: one(subscriptions, {
    fields: [billingEvents.subscriptionId],
    references: [subscriptions.id],
  }),
}));

export const subscriptionChangesRelations = relations(
  subscriptionChanges,
  ({ one }) => ({
    subscription: one(subscriptions, {
      fields: [subscriptionChanges.subscriptionId],
      references: [subscriptions.id],
    }),
    changedByUser: one(users, {
      fields: [subscriptionChanges.changedByUserId],
      references: [users.id],
    }),
  }),
);

export const failedPaymentsRelations = relations(failedPayments, ({ one }) => ({
  subscription: one(subscriptions, {
    fields: [failedPayments.subscriptionId],
    references: [subscriptions.id],
  }),
  invoice: one(invoices, {
    fields: [failedPayments.invoiceId],
    references: [invoices.id],
  }),
}));

// Type exports
export type StripeCustomer = typeof stripeCustomers.$inferSelect;
export type NewStripeCustomer = typeof stripeCustomers.$inferInsert;

export type Plan = typeof plans.$inferSelect;
export type NewPlan = typeof plans.$inferInsert;

export type AddonPricing = typeof addonPricing.$inferSelect;
export type NewAddonPricing = typeof addonPricing.$inferInsert;

export type Subscription = typeof subscriptions.$inferSelect;
export type NewSubscription = typeof subscriptions.$inferInsert;

export type SubscriptionItem = typeof subscriptionItems.$inferSelect;
export type NewSubscriptionItem = typeof subscriptionItems.$inferInsert;

export type ProviderSubscription = typeof providerSubscriptions.$inferSelect;
export type NewProviderSubscription = typeof providerSubscriptions.$inferInsert;

export type ProviderPrice = typeof providerPrices.$inferSelect;
export type NewProviderPrice = typeof providerPrices.$inferInsert;

/**
 * The payment providers we can bill through.
 *
 * Lemon Squeezy goes live first (Merchant of Record: it is the seller of
 * record, handles tax itself, and pays out where Stripe does not). Stripe
 * returns once the LLC and a live Stripe account exist. Both stay — accounts
 * move over one at a time at their own renewal dates, so there is no moment
 * when only one provider is in use.
 *
 * Paddle joins them because Lemon Squeezy is CLOSING in March 2027. It is
 * also a Merchant of Record, so it replaces Lemon Squeezy's role rather than
 * Stripe's. The same one-at-a-time migration applies: nobody moves mid-period.
 *
 * Polar is the one that actually ships, and it is here because Paddle NEVER
 * REPLIED to the account application while Lemon Squeezy's March 2027 closure
 * kept approaching. It is a Merchant of Record too, so it stands in the same
 * slot as Lemon Squeezy and Paddle — not Stripe's. The deciding property is
 * payout: Polar pays out in Pakistan, where a plain Stripe account cannot be
 * held at all, so Polar is not merely a tax convenience here, it is the
 * difference between being paid and not.
 *
 * `provider_subscriptions.provider` is a plain varchar, not a Postgres enum,
 * precisely so adding one of these needs no migration.
 */
export const PAYMENT_PROVIDERS = [
  'stripe',
  'lemonsqueezy',
  'paddle',
  'polar',
] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];

/** Which part of a subscription a provider record pays for. */
export const PROVIDER_ITEM_TYPES = [
  'BASE_PLAN',
  'EXTRA_CHANNEL',
  'EXTRA_MEMBER',
  'EXTRA_WORKSPACE',
  'EXTRA_AI_TOKENS',
] as const;
export type ProviderItemType = (typeof PROVIDER_ITEM_TYPES)[number];

export type WorkspaceUsage = typeof workspaceUsage.$inferSelect;
export type NewWorkspaceUsage = typeof workspaceUsage.$inferInsert;

export type UsageEvent = typeof usageEvents.$inferSelect;
export type NewUsageEvent = typeof usageEvents.$inferInsert;

export type AiUsageLog = typeof aiUsageLog.$inferSelect;
export type NewAiUsageLog = typeof aiUsageLog.$inferInsert;

export type Invoice = typeof invoices.$inferSelect;
export type NewInvoice = typeof invoices.$inferInsert;

export type InvoiceLineItem = typeof invoiceLineItems.$inferSelect;
export type NewInvoiceLineItem = typeof invoiceLineItems.$inferInsert;

export type BillingEvent = typeof billingEvents.$inferSelect;
export type NewBillingEvent = typeof billingEvents.$inferInsert;

export type SubscriptionChange = typeof subscriptionChanges.$inferSelect;
export type NewSubscriptionChange = typeof subscriptionChanges.$inferInsert;

export type PaymentMethod = typeof paymentMethods.$inferSelect;
export type NewPaymentMethod = typeof paymentMethods.$inferInsert;

export type FailedPayment = typeof failedPayments.$inferSelect;
export type NewFailedPayment = typeof failedPayments.$inferInsert;
