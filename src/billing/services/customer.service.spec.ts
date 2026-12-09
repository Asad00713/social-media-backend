// `CustomerService` talks to the drizzle client it imports, not an injected
// one, so the module itself is replaced. Each chain records what it was given.
const state = {
  stored: [] as { id: number; userId: string; stripeCustomerId: string }[],
  users: [{ id: 'user-1', email: 'a@example.com', name: 'Asad' }],
  inserts: [] as Record<string, unknown>[],
  updates: [] as Record<string, unknown>[],
};

jest.mock('../../drizzle/db', () => {
  const { stripeCustomers } = jest.requireActual<
    typeof import('../../drizzle/schema')
  >('../../drizzle/schema');
  return {
    db: {
      select: () => ({
        from: (table: unknown) => ({
          where: () => ({
            limit: () =>
              Promise.resolve(
                table === stripeCustomers ? state.stored : state.users,
              ),
          }),
        }),
      }),
      insert: () => ({
        values: (v: Record<string, unknown>) => {
          state.inserts.push(v);
          return Promise.resolve();
        },
      }),
      update: () => ({
        set: (v: Record<string, unknown>) => {
          state.updates.push(v);
          return { where: () => Promise.resolve() };
        },
      }),
    },
  };
});

import { CustomerService } from './customer.service';

function makeService() {
  const stripe = {
    getCustomer: jest.fn(),
    createCustomer: jest.fn().mockResolvedValue({ id: 'cus_new' }),
  };
  return { service: new CustomerService(stripe as never), stripe };
}

beforeEach(() => {
  state.stored = [{ id: 7, userId: 'user-1', stripeCustomerId: 'cus_old' }];
  state.inserts = [];
  state.updates = [];
});

/**
 * A customer id saved while the app ran on a Stripe TEST key does not exist
 * under the LIVE key (and the other way round). Reusing it blindly made every
 * checkout for that user fail with "No such customer".
 */
describe('CustomerService.getOrCreateStripeCustomer', () => {
  it('reuses a stored customer that exists', async () => {
    const { service, stripe } = makeService();
    stripe.getCustomer.mockResolvedValue({ id: 'cus_old' });

    await expect(service.getOrCreateStripeCustomer('user-1')).resolves.toEqual({
      stripeCustomerId: 'cus_old',
      isNew: false,
    });
    expect(stripe.createCustomer).not.toHaveBeenCalled();
    expect(state.updates).toHaveLength(0);
  });

  // UPDATE, not insert: one row per user, and a second row would make the
  // next lookup pick either id.
  it('replaces a stored customer Stripe does not know', async () => {
    const { service, stripe } = makeService();
    stripe.getCustomer.mockRejectedValue({ code: 'resource_missing' });

    await expect(service.getOrCreateStripeCustomer('user-1')).resolves.toEqual({
      stripeCustomerId: 'cus_new',
      isNew: true,
    });
    expect(stripe.createCustomer).toHaveBeenCalledTimes(1);
    expect(state.updates).toEqual([
      expect.objectContaining({ stripeCustomerId: 'cus_new' }),
    ]);
    expect(state.inserts).toHaveLength(0);
  });

  it('replaces a deleted customer', async () => {
    const { service, stripe } = makeService();
    stripe.getCustomer.mockResolvedValue({ id: 'cus_old', deleted: true });

    await expect(service.getOrCreateStripeCustomer('user-1')).resolves.toEqual({
      stripeCustomerId: 'cus_new',
      isNew: true,
    });
    expect(state.updates).toHaveLength(1);
    expect(state.inserts).toHaveLength(0);
  });

  // A rate limit or an outage says nothing about the customer: creating a
  // second one would split their billing history.
  it('rethrows any other Stripe error', async () => {
    const { service, stripe } = makeService();
    stripe.getCustomer.mockRejectedValue({ code: 'rate_limit' });

    await expect(service.getOrCreateStripeCustomer('user-1')).rejects.toEqual({
      code: 'rate_limit',
    });
    expect(stripe.createCustomer).not.toHaveBeenCalled();
    expect(state.updates).toHaveLength(0);
  });

  it('creates and inserts a customer for a first-time payer', async () => {
    state.stored = [];
    const { service, stripe } = makeService();

    await expect(service.getOrCreateStripeCustomer('user-1')).resolves.toEqual({
      stripeCustomerId: 'cus_new',
      isNew: true,
    });
    expect(stripe.getCustomer).not.toHaveBeenCalled();
    expect(state.inserts).toEqual([
      expect.objectContaining({
        userId: 'user-1',
        stripeCustomerId: 'cus_new',
      }),
    ]);
  });
});
