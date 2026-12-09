import { Injectable, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { StripeService } from '../../stripe/stripe.service';
import { db } from '../../drizzle/db';
import { stripeCustomers, users } from '../../drizzle/schema';

@Injectable()
export class CustomerService {
  constructor(private stripeService: StripeService) {}

  async getOrCreateStripeCustomer(userId: string): Promise<{
    stripeCustomerId: string;
    isNew: boolean;
  }> {
    // Check if customer already exists in our database
    const existingCustomer = await db
      .select()
      .from(stripeCustomers)
      .where(eq(stripeCustomers.userId, userId))
      .limit(1);

    if (existingCustomer.length > 0) {
      const stored = existingCustomer[0];
      if (await this.existsAtStripe(stored.stripeCustomerId)) {
        return { stripeCustomerId: stored.stripeCustomerId, isNew: false };
      }
      // Saved under another Stripe account or mode (a test key, before the
      // live one), or deleted at Stripe. Reusing it fails every checkout with
      // "No such customer", so this user gets a fresh customer in its place.
      return this.createAndStore(userId, stored.id);
    }

    return this.createAndStore(userId);
  }

  /**
   * Whether the current Stripe account knows this customer. Only "missing"
   * and "deleted" answer no; any other error (a rate limit, an outage) is
   * rethrown, because creating a second customer then would split one
   * person's billing history.
   */
  private async existsAtStripe(customerId: string): Promise<boolean> {
    try {
      const customer = (await this.stripeService.getCustomer(customerId)) as {
        deleted?: boolean;
      };
      return customer.deleted !== true;
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === 'resource_missing') {
        return false;
      }
      throw err;
    }
  }

  /**
   * Create the Stripe customer and save it: a new row, or — when the stored
   * id is dead — the SAME row updated, so a user never has two.
   */
  private async createAndStore(
    userId: string,
    existingRowId?: number,
  ): Promise<{ stripeCustomerId: string; isNew: boolean }> {
    // Get user details
    const user = await db
      .select()
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (user.length === 0) {
      throw new NotFoundException('User not found');
    }

    // Create Stripe customer
    const stripeCustomer = await this.stripeService.createCustomer({
      email: user[0].email,
      name: user[0].name || undefined,
      metadata: {
        userId: userId,
      },
    });

    // Save to our database
    if (existingRowId !== undefined) {
      await db
        .update(stripeCustomers)
        .set({
          stripeCustomerId: stripeCustomer.id,
          email: user[0].email,
        })
        .where(eq(stripeCustomers.id, existingRowId));
    } else {
      await db.insert(stripeCustomers).values({
        userId: userId,
        stripeCustomerId: stripeCustomer.id,
        email: user[0].email,
      });
    }

    return {
      stripeCustomerId: stripeCustomer.id,
      isNew: true,
    };
  }

  async getStripeCustomerId(userId: string): Promise<string | null> {
    const customer = await db
      .select()
      .from(stripeCustomers)
      .where(eq(stripeCustomers.userId, userId))
      .limit(1);

    return customer.length > 0 ? customer[0].stripeCustomerId : null;
  }

  async syncPaymentMethods(userId: string): Promise<void> {
    const stripeCustomerId = await this.getStripeCustomerId(userId);

    if (!stripeCustomerId) {
      throw new NotFoundException('Stripe customer not found');
    }

    // Get payment methods from Stripe
    const paymentMethods =
      await this.stripeService.listPaymentMethods(stripeCustomerId);

    // TODO: Sync with database payment_methods table
    // This will be implemented in Phase 6
  }
}
