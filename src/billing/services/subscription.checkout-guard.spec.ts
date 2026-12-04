import { ConflictException } from '@nestjs/common';

/**
 * A checkout must never sell a second base plan.
 *
 * Polar accounts allow several subscriptions at once, so a second checkout is
 * a second charge. The signup flow's plan step makes it reachable: the webhook
 * that flips the plan lands seconds after the customer is redirected back, and
 * a reload in that gap would otherwise offer the pay button again.
 */

// `db` is a module import in the service, so it is replaced here. Each
// `select()` chain resolves to the next queued result, in call order:
// workspace, plan, the account's subscription row.
const queue: unknown[][] = [];
jest.mock('../../drizzle/db', () => {
  const chain = () => {
    const c: Record<string, unknown> = {};
    c.from = () => c;
    c.where = () => c;
    c.limit = () => Promise.resolve(queue.shift() ?? []);
    return c;
  };
  return { db: { select: () => chain() } };
});

import {
  SubscriptionService,
  isPayingSubscription,
} from './subscription.service';

const createCheckout = jest
  .fn()
  .mockResolvedValue({ url: 'https://pay.test/c' });

function service(): SubscriptionService {
  return new SubscriptionService(
    {} as never,
    {} as never,
    {} as never,
    { adapterFor: jest.fn().mockResolvedValue({ createCheckout }) } as never,
  );
}

const DTO = { workspaceId: 'ws-1', userId: 'u-1', planCode: 'PRO' };
const WORKSPACE = [{ id: 'ws-1' }];
const PRO = [{ code: 'PRO', basePriceCents: 2900 }];

beforeEach(() => {
  queue.length = 0;
  createCheckout.mockClear();
});

describe('createCheckoutSession: one base plan per account', () => {
  it('refuses when the account already pays for a plan', async () => {
    queue.push(WORKSPACE, PRO, [{ planCode: 'BASIC', status: 'active' }]);
    await expect(service().createCheckoutSession(DTO)).rejects.toThrow(
      ConflictException,
    );
    expect(createCheckout).not.toHaveBeenCalled();
  });

  it('opens a checkout for an account on Free, passing the return target', async () => {
    queue.push(WORKSPACE, PRO, [{ planCode: 'FREE', status: 'active' }]);
    await expect(
      service().createCheckoutSession({ ...DTO, returnTo: 'onboarding' }),
    ).resolves.toEqual({ url: 'https://pay.test/c' });
    expect(createCheckout).toHaveBeenCalledWith('u-1', 'PRO', 'ws-1', {
      returnTo: 'onboarding',
    });
  });

  it('opens a checkout when a paid plan has ENDED', async () => {
    queue.push(WORKSPACE, PRO, [{ planCode: 'PRO', status: 'canceled' }]);
    await service().createCheckoutSession(DTO);
    expect(createCheckout).toHaveBeenCalledTimes(1);
  });

  it('opens a checkout when the account has no subscription row yet', async () => {
    queue.push(WORKSPACE, PRO, []);
    await service().createCheckoutSession(DTO);
    expect(createCheckout).toHaveBeenCalledTimes(1);
  });
});

describe('isPayingSubscription', () => {
  it('is true for a paid plan that still bills, in any live status', () => {
    for (const status of [
      'active',
      'trialing',
      'past_due',
      'paused',
      'ACTIVE',
    ]) {
      expect(isPayingSubscription({ planCode: 'PRO', status })).toBe(true);
    }
  });

  it('is false for Free, a missing row, or an ended paid plan', () => {
    expect(isPayingSubscription(undefined)).toBe(false);
    expect(isPayingSubscription({ planCode: 'FREE', status: 'active' })).toBe(
      false,
    );
    expect(isPayingSubscription({ planCode: null, status: 'active' })).toBe(
      false,
    );
    for (const status of [
      'canceled',
      'cancelled',
      'expired',
      'incomplete_expired',
    ]) {
      expect(isPayingSubscription({ planCode: 'MAX', status })).toBe(false);
    }
  });
});
