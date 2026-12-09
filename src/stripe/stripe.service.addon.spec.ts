// The service imports the drizzle client at module load; these tests never
// reach the database.
jest.mock('../drizzle/db', () => ({ db: {} }));

import { StripeService } from './stripe.service';

function makeService() {
  const stripe = {
    subscriptionItems: {
      create: jest.fn().mockResolvedValue({ id: 'si_new' }),
      update: jest.fn().mockResolvedValue({ id: 'si_1' }),
      del: jest.fn().mockResolvedValue({ id: 'si_1', deleted: true }),
    },
    invoices: {
      create: jest.fn(),
      pay: jest.fn(),
      finalizeInvoice: jest.fn(),
    },
    subscriptions: { retrieve: jest.fn() },
    checkout: {
      sessions: {
        create: jest
          .fn<Promise<{ url: string }>, [Record<string, unknown>]>()
          .mockResolvedValue({ url: 'https://stripe.test/c' }),
      },
    },
  };
  const service = new StripeService({} as never);
  // The real client is built in onModuleInit from STRIPE_SECRET_KEY; these
  // tests swap in a fake so nothing reaches Stripe.
  (service as unknown as { stripe: typeof stripe }).stripe = stripe;
  return { service, stripe };
}

/**
 * Add-ons are charged the way upgrades are: prorated to the second, invoiced
 * and collected by Stripe in the same call, all-or-nothing. They used to be
 * created first and invoiced by hand afterwards, so a declined card threw
 * AFTER the billable line already existed, and a 3DS challenge was swallowed
 * and the add-on granted unpaid.
 */
describe('StripeService add-on lines', () => {
  it('charges a new add-on now and refuses it whole if payment fails', async () => {
    const { service, stripe } = makeService();

    await service.addSubscriptionItem({
      subscriptionId: 'sub_1',
      priceId: 'price_ch',
      quantity: 2,
    });

    expect(stripe.subscriptionItems.create).toHaveBeenCalledWith({
      subscription: 'sub_1',
      price: 'price_ch',
      quantity: 2,
      proration_behavior: 'always_invoice',
      payment_behavior: 'error_if_incomplete',
    });
    expect(stripe.invoices.create).not.toHaveBeenCalled();
    expect(stripe.invoices.pay).not.toHaveBeenCalled();
  });

  it('charges a higher quantity the same way', async () => {
    const { service, stripe } = makeService();

    await service.updateSubscriptionItem('si_1', 3, 'up');

    expect(stripe.subscriptionItems.update).toHaveBeenCalledWith('si_1', {
      quantity: 3,
      proration_behavior: 'always_invoice',
      payment_behavior: 'error_if_incomplete',
    });
    expect(stripe.invoices.create).not.toHaveBeenCalled();
  });

  // The month was paid for and runs to its end: a lower quantity only makes
  // the NEXT invoice smaller. `create_prorations` credited the unused days,
  // which is a refund the billing page promises never happens.
  it('bills nothing now for a lower quantity', async () => {
    const { service, stripe } = makeService();

    await service.updateSubscriptionItem('si_1', 1, 'down');

    expect(stripe.subscriptionItems.update).toHaveBeenCalledWith('si_1', {
      quantity: 1,
      proration_behavior: 'none',
    });
  });

  it('bills nothing now for a removed add-on', async () => {
    const { service, stripe } = makeService();

    await service.deleteSubscriptionItem('si_1');

    expect(stripe.subscriptionItems.del).toHaveBeenCalledWith('si_1', {
      proration_behavior: 'none',
    });
  });
});

describe('StripeService checkout session tax', () => {
  const BASE = {
    customerId: 'cus_1',
    priceId: 'price_pro',
    successUrl: 'https://app.test/ok',
    cancelUrl: 'https://app.test/no',
    metadata: { workspaceId: 'ws-1', userId: 'u-1', planCode: 'PRO' },
  };

  // Stripe Tax needs an address to compute tax from; for an existing
  // customer Checkout only saves the one entered if told to
  // (`customer_update.address = 'auto'`). Name rides along so a business
  // buyer's invoice carries the name they typed with their tax id.
  it('collects address and tax id, and computes tax, when on', async () => {
    const { service, stripe } = makeService();
    await service.createCheckoutSession({ ...BASE, automaticTax: true });
    expect(stripe.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        automatic_tax: { enabled: true },
        billing_address_collection: 'required',
        tax_id_collection: { enabled: true },
        customer_update: { address: 'auto', name: 'auto' },
      }),
    );
  });

  it('sends none of the tax settings when off', async () => {
    const { service, stripe } = makeService();
    await service.createCheckoutSession({ ...BASE, automaticTax: false });
    const params = stripe.checkout.sessions.create.mock.calls[0][0];
    expect(params).not.toHaveProperty('automatic_tax');
    expect(params).not.toHaveProperty('billing_address_collection');
    expect(params).not.toHaveProperty('tax_id_collection');
    expect(params).not.toHaveProperty('customer_update');
  });
});
