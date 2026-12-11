import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { BillingController } from './billing.controller';
import { SubscriptionService } from './services/subscription.service';
import { WebhookService } from './services/webhook.service';
import { LemonSqueezyWebhookService } from './services/lemonsqueezy-webhook.service';
import { PaddleWebhookService } from './services/paddle-webhook.service';
import { PolarWebhookService } from './services/polar-webhook.service';
import { UsageService } from './services/usage.service';
import { AddonService } from './services/addon.service';
import { PlanChangeService } from './services/plan-change.service';
import { DashboardService } from './services/dashboard.service';
import { InvoiceService } from './services/invoice.service';
import { BillingOverviewService } from './services/billing-overview.service';
import { PaymentMethodService } from './services/payment-method.service';
import { StripeService } from '../stripe/stripe.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { WorkspaceRoleGuard } from '../workspace-members/workspace-role.guard';

const STUBBED_SERVICES = [
  SubscriptionService,
  WebhookService,
  LemonSqueezyWebhookService,
  PaddleWebhookService,
  PolarWebhookService,
  UsageService,
  AddonService,
  PlanChangeService,
  DashboardService,
  InvoiceService,
  PaymentMethodService,
  StripeService,
];

describe('BillingController', () => {
  let controller: BillingController;
  const overview = {
    overview: jest.fn().mockResolvedValue({ status: 'free' }),
    invoices: jest.fn().mockResolvedValue({ invoices: [] }),
    portalLink: jest.fn().mockResolvedValue({ url: 'https://p.test/x' }),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    // Every collaborator is a stub and both guards are overridden: this spec
    // is about the controller's own wiring, not the guards' dependencies
    // (WorkspaceRoleGuard needs WorkspaceRoleService, which its own specs and
    // every-workspace-route-guarded.spec.ts cover).
    const module: TestingModule = await Test.createTestingModule({
      controllers: [BillingController],
      providers: [
        ...STUBBED_SERVICES.map((provide) => ({ provide, useValue: {} })),
        { provide: BillingOverviewService, useValue: overview },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(WorkspaceRoleGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<BillingController>(BillingController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('settings billing endpoints', () => {
    it('GET overview asks for the route workspace', async () => {
      await expect(controller.getBillingOverview('ws-1')).resolves.toEqual({
        status: 'free',
      });
      expect(overview.overview).toHaveBeenCalledWith('ws-1');
    });

    it('GET invoices/provider passes the limit through as a number', async () => {
      await controller.getProviderInvoices('ws-1', '50');
      expect(overview.invoices).toHaveBeenCalledWith('ws-1', 50);
    });

    it('GET invoices/provider leaves the default to the service when no limit is sent', async () => {
      await controller.getProviderInvoices('ws-1');
      expect(overview.invoices).toHaveBeenCalledWith('ws-1', undefined);
    });

    it('POST portal-link passes the route workspace and the intent', async () => {
      await expect(
        controller.createPortalLink('ws-1', {
          intent: 'update_payment_method',
        }),
      ).resolves.toEqual({ url: 'https://p.test/x' });
      expect(overview.portalLink).toHaveBeenCalledWith(
        'ws-1',
        'update_payment_method',
      );
    });
  });

  describe('plan change', () => {
    it('passes the quoted moment through to the change', async () => {
      const changePlan = jest.fn().mockResolvedValue({ success: true });
      (
        controller as unknown as {
          planChangeService: { changePlan: jest.Mock };
        }
      ).planChangeService.changePlan = changePlan;

      await controller.changePlan(
        'ws-1',
        { userId: 'user-1', email: 'u@example.test' },
        { newPlanCode: 'MAX', prorationDate: 1_800_000_000 },
      );

      expect(changePlan).toHaveBeenCalledWith('ws-1', 'user-1', 'MAX', {
        prorationDate: 1_800_000_000,
      });
    });
  });

  describe('Stripe webhook', () => {
    function stripeStubs(construct: () => unknown) {
      const handleWebhook = jest.fn().mockResolvedValue(undefined);
      Object.assign(
        (controller as unknown as { stripeService: object }).stripeService,
        { constructWebhookEvent: jest.fn(construct) },
      );
      Object.assign(
        (controller as unknown as { webhookService: object }).webhookService,
        { handleWebhook },
      );
      return handleWebhook;
    }
    const req = { rawBody: Buffer.from('{}') } as never;

    it('answers a bad Stripe signature with 400', async () => {
      const handleWebhook = stripeStubs(() => {
        throw Object.assign(new Error('No signatures found'), {
          type: 'StripeSignatureVerificationError',
        });
      });

      await expect(
        controller.handleStripeWebhook(req, 'bad'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(handleWebhook).not.toHaveBeenCalled();
    });

    // A missing secret is our config fault, not the sender's: it must stay
    // a loud 500 rather than look like a forged request.
    it('still 500s when the webhook secret is missing', async () => {
      const missing = new Error('STRIPE_WEBHOOK_SECRET is not defined');
      stripeStubs(() => {
        throw missing;
      });

      await expect(controller.handleStripeWebhook(req, 'sig')).rejects.toBe(
        missing,
      );
    });
  });
});
