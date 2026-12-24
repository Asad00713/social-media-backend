import { Module } from '@nestjs/common';
import { BillingService } from './billing.service';
import { BillingController } from './billing.controller';
import { CustomerService } from './services/customer.service';
import { SubscriptionService } from './services/subscription.service';
import { WebhookService } from './services/webhook.service';
import { LemonSqueezyWebhookService } from './services/lemonsqueezy-webhook.service';
import { UsageService } from './services/usage.service';
import { AddonService } from './services/addon.service';
import { PlanChangeService } from './services/plan-change.service';
import { DashboardService } from './services/dashboard.service';
import { InvoiceService } from './services/invoice.service';
import { BillingOverviewService } from './services/billing-overview.service';
import { PaymentMethodService } from './services/payment-method.service';
import { SubscriptionLookupService } from './services/subscription-lookup.service';
import { AccountChannelsService } from './services/account-channels.service';
import { ChannelLockSweepService } from './services/channel-lock-sweep.service';
import { PostQueueService } from './services/post-queue.service';
import { PaymentAlertsService } from './services/payment-alerts.service';
import { StripeModule } from '../stripe/stripe.module';
import { DrizzleModule } from '../drizzle/drizzle.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ProviderRegistryService } from './providers/provider-registry.service';
import { CatalogueService } from './providers/catalogue.service';
import { LemonSqueezyClient } from './providers/lemonsqueezy.client';
import { StripeAdapter } from './providers/stripe.adapter';
import { LemonSqueezyAdapter } from './providers/lemonsqueezy.adapter';
import { PaddleClient } from './providers/paddle.client';
import { PaddleAdapter } from './providers/paddle.adapter';
import { PolarClient } from './providers/polar.client';
import { PolarAdapter } from './providers/polar.adapter';
import { PaddleWebhookService } from './services/paddle-webhook.service';
import { PolarWebhookService } from './services/polar-webhook.service';
import { WorkspaceRoleModule } from '../workspace-members/workspace-role.module';
import { EmailModule } from '../email/email.module';
import { NotificationPreferencesModule } from '../notification-preferences/notification-preferences.module';
import { BillingEmailService } from './services/billing-email.service';
import { TrialEndingCron } from './services/trial-ending.cron';
import { PlanFeatureGuard } from './plan/plan-feature.guard';

/**
 * Adapters announce themselves to the registry at boot instead of being
 * injected into it.
 *
 * Injecting them would invert the dependency the wrong way: the registry would
 * have to import every adapter, each adapter already depends on the catalogue
 * and its own client, and adding another provider would mean editing the
 * registry. Nest resolves this factory only after ALL FOUR adapters are
 * constructed, so the map is complete before the first request.
 */
const PROVIDER_ADAPTER_REGISTRATION = {
  provide: 'PROVIDER_ADAPTER_REGISTRATION',
  inject: [
    ProviderRegistryService,
    StripeAdapter,
    LemonSqueezyAdapter,
    PaddleAdapter,
    PolarAdapter,
  ],
  useFactory: (
    registry: ProviderRegistryService,
    stripe: StripeAdapter,
    lemonsqueezy: LemonSqueezyAdapter,
    paddle: PaddleAdapter,
    polar: PolarAdapter,
  ): true => {
    registry.register(stripe);
    registry.register(lemonsqueezy);
    registry.register(paddle);
    registry.register(polar);
    return true;
  },
};

@Module({
  imports: [
    WorkspaceRoleModule,
    StripeModule,
    DrizzleModule,
    NotificationsModule,
    EmailModule,
    NotificationPreferencesModule,
  ],
  providers: [
    BillingEmailService,
    TrialEndingCron,
    BillingService,
    CustomerService,
    SubscriptionService,
    WebhookService,
    LemonSqueezyWebhookService,
    UsageService,
    AddonService,
    PlanChangeService,
    DashboardService,
    InvoiceService,
    BillingOverviewService,
    PaymentMethodService,
    SubscriptionLookupService,
    PostQueueService,
    PaymentAlertsService,
    AccountChannelsService,
    ChannelLockSweepService,
    ProviderRegistryService,
    CatalogueService,
    LemonSqueezyClient,
    PaddleClient,
    PaddleWebhookService,
    PolarClient,
    PolarWebhookService,
    StripeAdapter,
    LemonSqueezyAdapter,
    PaddleAdapter,
    PolarAdapter,
    PROVIDER_ADAPTER_REGISTRATION,
    // Not an APP_GUARD: plan gating is opt-in per controller via
    // @RequiresFeature. See requires-feature.decorator.ts for why a global
    // plan guard would be worse than a per-controller one.
    PlanFeatureGuard,
  ],
  controllers: [BillingController],
  exports: [
    // Maestro's billing tool reads the overview and edits invoice details.
    BillingOverviewService,
    CustomerService,
    SubscriptionService,
    WebhookService,
    LemonSqueezyWebhookService,
    UsageService,
    AddonService,
    PlanChangeService,
    DashboardService,
    InvoiceService,
    PaymentMethodService,
    SubscriptionLookupService,
    PostQueueService,
    AccountChannelsService,
    ProviderRegistryService,
    CatalogueService,
    StripeAdapter,
    LemonSqueezyAdapter,
    PaddleAdapter,
    PolarAdapter,
    PlanFeatureGuard,
  ],
})
export class BillingModule {}
