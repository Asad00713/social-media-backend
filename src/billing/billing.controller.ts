import type Stripe from 'stripe';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import {
  BadRequestException,
  Controller,
  Post,
  Patch,
  Delete,
  Get,
  Body,
  Param,
  Query,
  Req,
  ForbiddenException,
  Headers,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import { SubscriptionService } from './services/subscription.service';
import { WebhookService } from './services/webhook.service';
import { LemonSqueezyWebhookService } from './services/lemonsqueezy-webhook.service';
import { PaddleWebhookService } from './services/paddle-webhook.service';
import { PolarWebhookService } from './services/polar-webhook.service';
import { UsageService } from './services/usage.service';
import { AddonService } from './services/addon.service';
import type { PurchaseAddonOutcome } from './services/addon.service';
import { PlanChangeService } from './services/plan-change.service';
import { DashboardService } from './services/dashboard.service';
import { InvoiceService } from './services/invoice.service';
import { BillingOverviewService } from './services/billing-overview.service';
import { PaymentMethodService } from './services/payment-method.service';
import { StripeService } from '../stripe/stripe.service';
import {
  CreateSubscriptionBodyDto,
  CreateCheckoutSessionBodyDto,
  CancelSubscriptionBodyDto,
  PurchaseAddonBodyDto,
  RemoveAddonBodyDto,
  ChangePlanBodyDto,
  AddPaymentMethodBodyDto,
} from './dto/billing.dto';
import type { AddonTypeDto } from './dto/billing.dto';
import { PortalLinkDto } from './dto/portal-link.dto';
import { UpdateBillingDetailsDto } from './dto/billing-details.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { SkipSuspendCheck } from '../auth/decorators/skip-suspend-check.decorator';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';
import { RequireCapability } from '../workspace-members/require-capability.decorator';

// Billing stays reachable while a workspace is suspended — otherwise a
// suspended user could never pay to recover. See WorkspaceSuspendedGuard.
@SkipSuspendCheck()
@Controller('billing')
export class BillingController {
  constructor(
    private subscriptionService: SubscriptionService,
    private webhookService: WebhookService,
    private lemonSqueezyWebhookService: LemonSqueezyWebhookService,
    private paddleWebhookService: PaddleWebhookService,
    private polarWebhookService: PolarWebhookService,
    private usageService: UsageService,
    private addonService: AddonService,
    private planChangeService: PlanChangeService,
    private dashboardService: DashboardService,
    private invoiceService: InvoiceService,
    private paymentMethodService: PaymentMethodService,
    private stripeService: StripeService,
    private billingOverviewService: BillingOverviewService,
  ) {}

  /**
   * Hard-reset billing back to FREE. Use when the DB references a Stripe
   * subscription that no longer exists (test data wipe, mode mismatch).
   * After reset, user must go through the normal subscribe flow which
   * requires adding a payment method first.
   */
  @Post('workspaces/:workspaceId/reset')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.OK)
  async resetBillingState(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string },
  ) {
    return this.subscriptionService.resetBillingState(workspaceId, user.userId);
  }

  @Post('workspaces/:workspaceId/subscription')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.CREATED)
  async createSubscription(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body() body: CreateSubscriptionBodyDto,
  ) {
    return await this.subscriptionService.createSubscription({
      workspaceId,
      userId: user.userId,
      planCode: body.planCode,
      paymentMethodId: body.paymentMethodId,
      trialPeriodDays: body.trialPeriodDays,
    });
  }

  @Post('workspaces/:workspaceId/checkout-session')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.OK)
  async createCheckoutSession(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string },
    @Body() body: CreateCheckoutSessionBodyDto,
  ) {
    return await this.subscriptionService.createCheckoutSession({
      workspaceId,
      userId: user.userId,
      planCode: body.planCode,
      returnTo: body.returnTo,
    });
  }

  /**
   * Pause billing without cancelling. The safe alternative to a downgrade that
   * would lock channels or lose scheduled work.
   */
  @Post('subscription/pause')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async pauseSubscription(@CurrentUser() user: { userId: string }) {
    return await this.subscriptionService.pauseSubscription(user.userId);
  }

  @Post('subscription/resume')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async resumeSubscription(@CurrentUser() user: { userId: string }) {
    return await this.subscriptionService.resumeSubscription(user.userId);
  }

  @Get('workspaces/:workspaceId/subscription')
  @RequireCapability('team:view')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async getSubscription(@Param('workspaceId') workspaceId: string) {
    return await this.subscriptionService.getSubscriptionByWorkspaceId(
      workspaceId,
    );
  }

  @Delete('workspaces/:workspaceId/subscription')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.OK)
  async cancelSubscription(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body() body: CancelSubscriptionBodyDto,
  ) {
    return await this.subscriptionService.cancelSubscription(
      workspaceId,
      user.userId,
      body.cancelAtPeriodEnd ?? true,
      body.reason,
    );
  }

  // Usage endpoints
  @Get('workspaces/:workspaceId/usage')
  @RequireCapability('team:view')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async getWorkspaceUsage(@Param('workspaceId') workspaceId: string) {
    return await this.usageService.getWorkspaceUsageView(workspaceId);
  }

  @Get('users/workspace-limits')
  @UseGuards(JwtAuthGuard)
  async getUserWorkspaceLimits(
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return await this.usageService.getWorkspaceLimits(user.userId);
  }

  @Post('workspaces/:workspaceId/usage/recalculate')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.OK)
  async recalculateUsage(@Param('workspaceId') workspaceId: string) {
    await this.usageService.recalculateWorkspaceUsage(workspaceId);
    return { message: 'Usage recalculated successfully' };
  }

  // Add-on endpoints
  @Get('workspaces/:workspaceId/addons')
  @RequireCapability('team:view')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async getAvailableAddons(@Param('workspaceId') workspaceId: string) {
    return await this.addonService.getAvailableAddons(workspaceId);
  }

  @Get('workspaces/:workspaceId/addons/current')
  @RequireCapability('team:view')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async getCurrentAddons(@Param('workspaceId') workspaceId: string) {
    return await this.addonService.getCurrentAddons(workspaceId);
  }

  /**
   * Buy an add-on.
   *
   * Answers with one of TWO shapes, discriminated by `status`. Stripe can add
   * the line item and invoice on the spot, so it returns
   * `{ status: 'completed', ... }`. Lemon Squeezy has no API that creates a
   * subscription, so a brand-new add-on comes back as
   * `{ status: 'checkout_required', checkoutUrl }` and the frontend must
   * redirect - nothing has been bought or granted yet at that point.
   */
  @Post('workspaces/:workspaceId/addons')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.CREATED)
  async purchaseAddon(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body() body: PurchaseAddonBodyDto,
  ): Promise<PurchaseAddonOutcome> {
    return await this.addonService.purchaseAddon({
      workspaceId,
      userId: user.userId,
      addonType: body.addonType,
      quantity: body.quantity,
    });
  }

  @Delete('workspaces/:workspaceId/addons/:addonType')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.OK)
  async removeAddon(
    @Param('workspaceId') workspaceId: string,
    @Param('addonType') addonType: AddonTypeDto,
    @CurrentUser() user: { userId: string; email: string },
    @Body() body: RemoveAddonBodyDto,
  ) {
    return await this.addonService.removeAddon(
      workspaceId,
      user.userId,
      addonType,
      body.quantity,
    );
  }

  // Plan endpoints
  @Get('plans')
  async getAllPlans() {
    // Public endpoint - returns all available plans without workspace context
    return await this.planChangeService.getAllPlans();
  }

  @Get('workspaces/:workspaceId/plans')
  @RequireCapability('team:view')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async getPlansForWorkspace(@Param('workspaceId') workspaceId: string) {
    return await this.planChangeService.getAvailablePlans(workspaceId);
  }

  @Get('workspaces/:workspaceId/plan-change/preview')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async previewPlanChange(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Query('newPlanCode') newPlanCode: string,
  ) {
    // `quote`: the owner is about to confirm, so ask the provider what the
    // change charges today.
    return await this.planChangeService.previewPlanChange(
      workspaceId,
      user.userId,
      newPlanCode,
      { quote: true },
    );
  }

  @Post('workspaces/:workspaceId/plan-change')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.OK)
  async changePlan(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
    @Body() body: ChangePlanBodyDto,
  ) {
    return await this.planChangeService.changePlan(
      workspaceId,
      user.userId,
      body.newPlanCode,
      { prorationDate: body.prorationDate },
    );
  }

  @Post('workspaces/:workspaceId/downgrade-to-free')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.OK)
  async downgradeToFree(
    @Param('workspaceId') workspaceId: string,
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return await this.planChangeService.downgradeToFree(
      workspaceId,
      user.userId,
    );
  }

  // Dashboard endpoints
  @Get('workspaces/:workspaceId/dashboard')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async getWorkspaceDashboard(@Param('workspaceId') workspaceId: string) {
    return await this.dashboardService.getWorkspaceDashboard(workspaceId);
  }

  @Get('users/billing-summary')
  @UseGuards(JwtAuthGuard)
  async getUserBillingSummary(
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return await this.dashboardService.getUserBillingSummary(user.userId);
  }

  @Get('workspaces/:workspaceId/subscription-history')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async getSubscriptionHistory(
    @Param('workspaceId') workspaceId: string,
    @Query('limit') limit?: string,
  ) {
    return await this.dashboardService.getSubscriptionHistory(
      workspaceId,
      limit ? parseInt(limit, 10) : 20,
    );
  }

  // Settings > Plan & billing: one call for the whole page, the provider's own
  // invoice list, and a signed link into the provider's portal.
  @Get('workspaces/:workspaceId/overview')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async getBillingOverview(@Param('workspaceId') workspaceId: string) {
    return await this.billingOverviewService.overview(workspaceId);
  }

  // Declared before any `invoices/:x` route so "provider" is never read as an id.
  @Get('workspaces/:workspaceId/invoices/provider')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async getProviderInvoices(
    @Param('workspaceId') workspaceId: string,
    @Query('limit') limit?: string,
  ) {
    const parsed = limit ? parseInt(limit, 10) : undefined;
    return await this.billingOverviewService.invoices(workspaceId, parsed);
  }

  @Post('workspaces/:workspaceId/portal-link')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.OK)
  async createPortalLink(
    @Param('workspaceId') workspaceId: string,
    @Body() body: PortalLinkDto,
  ) {
    return await this.billingOverviewService.portalLink(
      workspaceId,
      body.intent,
    );
  }

  // The invoice name, address and tax ID, edited in our page instead of the
  // provider's portal. 204: the page refetches the overview for the new values.
  @Patch('workspaces/:workspaceId/billing-details')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  async updateBillingDetails(
    @Param('workspaceId') workspaceId: string,
    @Body() body: UpdateBillingDetailsDto,
  ): Promise<void> {
    await this.billingOverviewService.updateBillingDetails(workspaceId, body);
  }

  // Invoice endpoints
  @Get('workspaces/:workspaceId/invoices')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async getWorkspaceInvoices(
    @Param('workspaceId') workspaceId: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return await this.invoiceService.getWorkspaceInvoices(
      workspaceId,
      limit ? parseInt(limit, 10) : 10,
      offset ? parseInt(offset, 10) : 0,
    );
  }

  @Get('users/invoices')
  @UseGuards(JwtAuthGuard)
  async getUserInvoices(
    @CurrentUser() user: { userId: string; email: string },
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return await this.invoiceService.getUserInvoices(
      user.userId,
      limit ? parseInt(limit, 10) : 10,
      offset ? parseInt(offset, 10) : 0,
    );
  }

  @Get('invoices/:invoiceId')
  @UseGuards(JwtAuthGuard)
  async getInvoiceDetails(
    @Param('invoiceId') invoiceId: string,
    @CurrentUser() user: { userId: string; role?: string },
  ) {
    return await this.invoiceService.getInvoiceDetails(
      parseInt(invoiceId, 10),
      user,
    );
  }

  @Get('invoices/:invoiceId/pdf')
  @UseGuards(JwtAuthGuard)
  async getInvoicePdf(
    @Param('invoiceId') invoiceId: string,
    @CurrentUser() user: { userId: string; role?: string },
  ) {
    const pdfUrl = await this.invoiceService.getInvoicePdfUrl(
      parseInt(invoiceId, 10),
      user,
    );
    return { pdfUrl };
  }

  @Get('workspaces/:workspaceId/upcoming-invoice')
  @RequireCapability('billing:manage')
  @UseGuards(JwtAuthGuard, WorkspaceRoleGuard)
  async getUpcomingInvoice(@Param('workspaceId') workspaceId: string) {
    return await this.invoiceService.getUpcomingInvoice(workspaceId);
  }

  // Payment method endpoints
  @Get('users/payment-methods')
  @UseGuards(JwtAuthGuard)
  async getPaymentMethods(
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return await this.paymentMethodService.getUserPaymentMethods(user.userId);
  }

  @Post('users/payment-methods')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async addPaymentMethod(
    @CurrentUser() user: { userId: string; email: string },
    @Body() body: AddPaymentMethodBodyDto,
  ) {
    return await this.paymentMethodService.addPaymentMethod(
      user.userId,
      body.paymentMethodId,
      body.setAsDefault,
    );
  }

  @Post('users/payment-methods/:paymentMethodId/set-default')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async setDefaultPaymentMethod(
    @CurrentUser() user: { userId: string; email: string },
    @Param('paymentMethodId') paymentMethodId: string,
  ) {
    return await this.paymentMethodService.setDefaultPaymentMethod(
      user.userId,
      parseInt(paymentMethodId, 10),
    );
  }

  @Delete('users/payment-methods/:paymentMethodId')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async removePaymentMethod(
    @CurrentUser() user: { userId: string; email: string },
    @Param('paymentMethodId') paymentMethodId: string,
  ) {
    return await this.paymentMethodService.removePaymentMethod(
      user.userId,
      parseInt(paymentMethodId, 10),
    );
  }

  @Post('users/payment-methods/setup-intent')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async createSetupIntent(
    @CurrentUser() user: { userId: string; email: string },
  ) {
    return await this.paymentMethodService.createSetupIntent(user.userId);
  }

  @Post('users/payment-methods/sync')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async syncPaymentMethods(
    @CurrentUser() user: { userId: string; email: string },
  ) {
    await this.paymentMethodService.syncPaymentMethodsFromStripe(user.userId);
    return { message: 'Payment methods synced successfully' };
  }

  @Post('webhooks/stripe')
  @HttpCode(HttpStatus.OK)
  async handleStripeWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('stripe-signature') signature: string,
  ) {
    const rawBody = req.rawBody;

    if (!rawBody) {
      throw new Error('Raw body is required for webhook verification');
    }

    // A forged or mangled request is the sender's fault: 400, not a 500
    // that pages us. A missing secret is ours and stays a 500.
    let event: Stripe.Event;
    try {
      event = this.stripeService.constructWebhookEvent(rawBody, signature);
    } catch (err: unknown) {
      if (
        (err as { type?: unknown } | null)?.type ===
        'StripeSignatureVerificationError'
      ) {
        throw new BadRequestException('Invalid Stripe signature');
      }
      throw err;
    }

    // Process webhook
    await this.webhookService.handleWebhook(event);

    return { received: true };
  }

  /**
   * Lemon Squeezy webhooks.
   *
   * Its own route with its own signature check, deliberately — neither webhook
   * route can reach the other provider's subscriptions, which is the third of
   * the design's three leak-prevention layers. There is nothing to route by
   * payload here: the provider is already known from the URL.
   *
   * `req.rawBody` is the same mechanism the Stripe route above uses (Nest is
   * created with `rawBody: true` in `main.ts`). It matters more here than
   * anywhere: HMAC-SHA256 is computed over the exact bytes Lemon Squeezy
   * signed, and `JSON.parse` then `JSON.stringify` reorders keys and changes
   * whitespace, so verifying a re-serialised body would reject every genuine
   * delivery.
   *
   * A failed verification is a 400, not a 500: an unsigned or forged body is a
   * client error and Lemon Squeezy should not retry it. A genuine handler
   * failure, by contrast, is left to propagate so the delivery IS retried.
   */
  @Post('webhooks/lemonsqueezy')
  @HttpCode(HttpStatus.OK)
  async handleLemonSqueezyWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-signature') signature: string,
  ) {
    const rawBody = req.rawBody;

    if (!rawBody) {
      throw new BadRequestException(
        'Raw body is required for webhook verification',
      );
    }

    if (!this.lemonSqueezyWebhookService.verifySignature(rawBody, signature)) {
      throw new BadRequestException('Invalid Lemon Squeezy signature');
    }

    // Parsed only AFTER the signature passed, so nothing unverified is ever
    // interpreted. A body that verified but is not JSON is a 400 rather than
    // an uncaught SyntaxError.
    let payload: { meta?: { event_name?: string } };
    try {
      payload = JSON.parse(rawBody.toString('utf8')) as {
        meta?: { event_name?: string };
      };
    } catch {
      throw new BadRequestException('Malformed Lemon Squeezy webhook body');
    }

    const eventName = payload?.meta?.event_name ?? '';
    await this.lemonSqueezyWebhookService.handleEvent(eventName, payload);

    return { received: true };
  }

  /**
   * Paddle webhooks.
   *
   * Its own route with its own signature check, for the same reason the other
   * two have theirs: neither route can reach another provider's
   * subscriptions, and the provider is known from the URL rather than guessed
   * from a payload.
   *
   * `req.rawBody` is load-bearing. Paddle signs `${timestamp}:${rawBody}`, so
   * a re-serialised body — `JSON.parse` then `JSON.stringify` reorders keys
   * and changes whitespace — would fail every genuine delivery, and the
   * failure looks exactly like a wrong secret.
   *
   * The signature header is `Paddle-Signature`, not the `x-signature` Lemon
   * Squeezy uses. Reading the wrong one rejects everything.
   *
   * A failed verification is a 400: a forged or unsigned body is a client
   * error and Paddle should not retry it. A genuine handler failure is left to
   * propagate so the delivery IS retried.
   */
  @Post('webhooks/paddle')
  @HttpCode(HttpStatus.OK)
  async handlePaddleWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('paddle-signature') signature: string,
  ) {
    const rawBody = req.rawBody;

    if (!rawBody) {
      throw new BadRequestException(
        'Raw body is required for webhook verification',
      );
    }

    if (!this.paddleWebhookService.verifySignature(rawBody, signature)) {
      throw new BadRequestException('Invalid Paddle signature');
    }

    // Parsed only AFTER the signature passed, so nothing unverified is ever
    // interpreted.
    let payload: { event_type?: string };
    try {
      payload = JSON.parse(rawBody.toString('utf8')) as {
        event_type?: string;
      };
    } catch {
      throw new BadRequestException('Malformed Paddle webhook body');
    }

    // `event_type` is top level on Paddle's envelope, not nested under `meta`
    // as Lemon Squeezy's `event_name` is.
    await this.paddleWebhookService.handleEvent(
      payload?.event_type ?? '',
      payload,
    );

    return { received: true };
  }
  /**
   * Polar webhooks.
   *
   * Its own route with its own signature check, for the same reason the other
   * three have theirs: no route can reach another provider's subscriptions,
   * and the provider is known from the URL rather than guessed from a payload.
   *
   * `req.rawBody` is load-bearing. Polar signs
   * `${webhook-id}.${webhook-timestamp}.${rawBody}`, so a re-serialised body —
   * `JSON.parse` then `JSON.stringify` reorders keys and changes whitespace —
   * would fail every genuine delivery, and the failure looks exactly like a
   * wrong secret. Polar's own troubleshooting says it plainly: "Pass the raw
   * body, byte for byte."
   *
   * THREE headers, not one. Polar uses Standard Webhooks, so the whole
   * `req.headers` bag is handed to the verifier rather than a single named
   * header: it needs `webhook-id`, `webhook-timestamp` and
   * `webhook-signature` together, and the util lower-cases them itself
   * because HTTP header case is not guaranteed.
   *
   * A failed verification is a 403 rather than the 400 the other routes
   * return. That is Polar's own documented contract for a bad signature, and
   * it matters here: Polar retries any non-2xx, and TEN CONSECUTIVE FAILED
   * EVENTS DISABLE THE ENDPOINT outright. A forged body should not count
   * toward that, and a 403 is what Polar expects for one.
   */
  @Post('webhooks/polar')
  @HttpCode(HttpStatus.OK)
  async handlePolarWebhook(@Req() req: RawBodyRequest<Request>) {
    const rawBody = req.rawBody;

    if (!rawBody) {
      throw new BadRequestException(
        'Raw body is required for webhook verification',
      );
    }

    if (
      !this.polarWebhookService.verifySignature(
        rawBody,
        req.headers as Record<string, string | string[] | undefined>,
      )
    ) {
      throw new ForbiddenException('Invalid Polar signature');
    }

    // Parsed only AFTER the signature passed, so nothing unverified is ever
    // interpreted.
    let payload: { type?: string };
    try {
      payload = JSON.parse(rawBody.toString('utf8')) as { type?: string };
    } catch {
      throw new BadRequestException('Malformed Polar webhook body');
    }

    // `type` is top level on Polar's envelope — not `event_type` as Paddle
    // spells it, and not nested under `meta` as Lemon Squeezy's `event_name`
    // is. Three providers, three spellings.
    await this.polarWebhookService.handleEvent(payload?.type ?? '', payload);

    return { received: true };
  }
}
