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
