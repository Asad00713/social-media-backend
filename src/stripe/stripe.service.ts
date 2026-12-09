import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';

@Injectable()
export class StripeService implements OnModuleInit {
  private stripe: Stripe;

  constructor(private configService: ConfigService) {}

  onModuleInit() {
    const apiKey = this.configService.get<string>('STRIPE_SECRET_KEY');

    if (!apiKey) {
      throw new Error(
        'STRIPE_SECRET_KEY is not defined in environment variables',
      );
    }

    this.stripe = new Stripe(apiKey, {
      apiVersion: '2025-12-15.clover',
      typescript: true,
    });
  }

  getClient(): Stripe {
    return this.stripe;
  }

  // Customer Methods
  async createCustomer(params: {
    email: string;
    name?: string;
    metadata?: Record<string, string>;
  }): Promise<Stripe.Customer> {
    return await this.stripe.customers.create({
      email: params.email,
      name: params.name,
      metadata: params.metadata,
    });
  }

  async getCustomer(customerId: string): Promise<Stripe.Customer> {
    return (await this.stripe.customers.retrieve(
      customerId,
    )) as Stripe.Customer;
  }

  async updateCustomer(
    customerId: string,
    params: Stripe.CustomerUpdateParams,
  ): Promise<Stripe.Customer> {
    return await this.stripe.customers.update(customerId, params);
  }

  // Subscription Methods
  async createSubscription(params: {
    customerId: string;
    priceId: string;
    metadata?: Record<string, string>;
    trialPeriodDays?: number;
  }): Promise<Stripe.Subscription> {
    const subscriptionParams: Stripe.SubscriptionCreateParams = {
      customer: params.customerId,
      items: [{ price: params.priceId }],
      metadata: params.metadata,
      payment_behavior: 'default_incomplete',
      payment_settings: {
        save_default_payment_method: 'on_subscription',
      },
      expand: ['latest_invoice.payment_intent'],
    };

    if (params.trialPeriodDays) {
      subscriptionParams.trial_period_days = params.trialPeriodDays;
    }

    return await this.stripe.subscriptions.create(subscriptionParams);
  }

  async createCheckoutSession(params: {
    customerId: string;
    priceId: string;
    successUrl: string;
    cancelUrl: string;
    metadata: Record<string, string>;
    /**
     * Stripe Tax. Stripe is not a Merchant of Record, so collecting tax is a
     * legal decision for the business; the caller reads it from config.
     * The subscription this checkout creates keeps automatic tax, so renewals
     * and upgrade prorations are taxed the same way.
     */
    automaticTax: boolean;
  }): Promise<Stripe.Checkout.Session> {
    // Tax is computed from the address typed at checkout. For an existing
    // customer Checkout saves that address only when told to
    // (`customer_update.address = 'auto'`); name rides along so a business
    // buyer's invoice carries the name they entered with their tax id.
    const tax: Partial<Stripe.Checkout.SessionCreateParams> =
      params.automaticTax
        ? {
            automatic_tax: { enabled: true },
            billing_address_collection: 'required',
            tax_id_collection: { enabled: true },
            customer_update: { address: 'auto', name: 'auto' },
          }
        : {};
    return await this.stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: params.customerId,
      line_items: [{ price: params.priceId, quantity: 1 }],
      success_url: params.successUrl,
      cancel_url: params.cancelUrl,
      metadata: params.metadata,
      subscription_data: { metadata: params.metadata },
      allow_promotion_codes: false,
      ...tax,
    });
  }

  async getSubscription(subscriptionId: string): Promise<Stripe.Subscription> {
    return await this.stripe.subscriptions.retrieve(subscriptionId, {
      expand: ['default_payment_method', 'latest_invoice'],
    });
  }

  async updateSubscription(
    subscriptionId: string,
    params: Stripe.SubscriptionUpdateParams,
  ): Promise<Stripe.Subscription> {
    return await this.stripe.subscriptions.update(subscriptionId, params);
  }

  /**
   * Stop collecting payment without ending the subscription.
   *
   * The safe off-ramp for a customer who would otherwise cancel: nothing is
   * deleted, no channel is disconnected, and resuming restores the plan
   * exactly. `void` means the paused months are never billed retroactively —
   * the alternative, `keep_as_draft`, would hand the customer a stack of
   * invoices the moment they came back.
   */
  async pauseSubscription(
    subscriptionId: string,
  ): Promise<Stripe.Subscription> {
    return await this.stripe.subscriptions.update(subscriptionId, {
      pause_collection: { behavior: 'void' },
    });
  }

  /** Resume a paused subscription; billing restarts on the normal anchor. */
  async resumeSubscription(
    subscriptionId: string,
  ): Promise<Stripe.Subscription> {
    return await this.stripe.subscriptions.update(subscriptionId, {
      pause_collection: null,
    });
  }

  async cancelSubscription(
    subscriptionId: string,
    cancelAtPeriodEnd: boolean = true,
  ): Promise<Stripe.Subscription> {
    if (cancelAtPeriodEnd) {
      return await this.stripe.subscriptions.update(subscriptionId, {
        cancel_at_period_end: true,
      });
    } else {
      return await this.stripe.subscriptions.cancel(subscriptionId);
    }
  }

  // Subscription Item Methods (for add-ons)
  //
  // More capacity is charged NOW for the days left in the period; less
  // capacity bills nothing now and only makes the next invoice smaller. The
  // billing date never moves, and Stripe computes the split itself.
  //
  // `always_invoice` prorates, invoices and collects in the same call, and
  // `error_if_incomplete` makes it all-or-nothing: a declined card, or a bank
  // that wants 3-D Secure, gets a 402 and the line is NOT added or changed.
  // These used to `create_prorations` and then invoice by hand afterwards, so
  // a declined card threw after the billable line already existed, and a 3DS
  // challenge was swallowed and the add-on granted unpaid. The invoice itself
  // reaches our database through the `invoice.*` webhooks, like every other.
  //
  // Decreases send `none`: `create_prorations` credited the unused days, a
  // refund the billing page promises never happens.
  async addSubscriptionItem(params: {
    subscriptionId: string;
    priceId: string;
    quantity: number;
  }): Promise<Stripe.SubscriptionItem> {
    return await this.stripe.subscriptionItems.create({
      subscription: params.subscriptionId,
      price: params.priceId,
      quantity: params.quantity,
      proration_behavior: 'always_invoice',
      payment_behavior: 'error_if_incomplete',
    });
  }

  async updateSubscriptionItem(
    itemId: string,
    quantity: number,
    direction: 'up' | 'down',
  ): Promise<Stripe.SubscriptionItem> {
    return await this.stripe.subscriptionItems.update(
      itemId,
      direction === 'up'
        ? {
            quantity,
            proration_behavior: 'always_invoice',
            payment_behavior: 'error_if_incomplete',
          }
        : { quantity, proration_behavior: 'none' },
    );
  }

  async deleteSubscriptionItem(
    itemId: string,
  ): Promise<Stripe.DeletedSubscriptionItem> {
    return await this.stripe.subscriptionItems.del(itemId, {
      proration_behavior: 'none',
    });
  }

  // Price Methods
  async createPrice(params: {
    productId: string;
    unitAmount: number;
    currency?: string;
    recurring?: {
      interval: 'month' | 'year';
    };
    metadata?: Record<string, string>;
  }): Promise<Stripe.Price> {
    return await this.stripe.prices.create({
      product: params.productId,
      unit_amount: params.unitAmount,
      currency: params.currency || 'usd',
      recurring: params.recurring,
      metadata: params.metadata,
    });
  }

  async getPrice(priceId: string): Promise<Stripe.Price> {
    return await this.stripe.prices.retrieve(priceId);
  }

  // Product Methods
  async createProduct(params: {
    name: string;
    description?: string;
    metadata?: Record<string, string>;
  }): Promise<Stripe.Product> {
    return await this.stripe.products.create({
      name: params.name,
      description: params.description,
      metadata: params.metadata,
    });
  }

  // Payment Method Methods
  async attachPaymentMethod(
    paymentMethodId: string,
    customerId: string,
  ): Promise<Stripe.PaymentMethod> {
    return await this.stripe.paymentMethods.attach(paymentMethodId, {
      customer: customerId,
    });
  }

  async detachPaymentMethod(
    paymentMethodId: string,
  ): Promise<Stripe.PaymentMethod> {
    return await this.stripe.paymentMethods.detach(paymentMethodId);
  }

  async setDefaultPaymentMethod(
    customerId: string,
    paymentMethodId: string,
  ): Promise<Stripe.Customer> {
    return await this.stripe.customers.update(customerId, {
      invoice_settings: {
        default_payment_method: paymentMethodId,
      },
    });
  }

  async listPaymentMethods(
    customerId: string,
  ): Promise<Stripe.PaymentMethod[]> {
    const paymentMethods = await this.stripe.paymentMethods.list({
      customer: customerId,
      type: 'card',
    });
    return paymentMethods.data;
  }

  async customerHasPaymentMethod(customerId: string): Promise<boolean> {
    const methods = await this.stripe.paymentMethods.list({
      customer: customerId,
      type: 'card',
      limit: 1,
    });
    return methods.data.length > 0;
  }

  // Invoice Methods
  async getInvoice(invoiceId: string): Promise<Stripe.Invoice> {
    return await this.stripe.invoices.retrieve(invoiceId);
  }

  async listInvoices(params: {
    customerId?: string;
    subscriptionId?: string;
    limit?: number;
  }): Promise<Stripe.Invoice[]> {
    const invoices = await this.stripe.invoices.list({
      customer: params.customerId,
      subscription: params.subscriptionId,
      limit: params.limit || 10,
    });
    return invoices.data;
  }

  // Webhook Methods
  constructWebhookEvent(
    payload: string | Buffer,
    signature: string,
  ): Stripe.Event {
    const webhookSecret = this.configService.get<string>(
      'STRIPE_WEBHOOK_SECRET',
    );

    if (!webhookSecret) {
      throw new Error('STRIPE_WEBHOOK_SECRET is not defined');
    }

    return this.stripe.webhooks.constructEvent(
      payload,
      signature,
      webhookSecret,
    );
  }

  // Upcoming Invoice (for proration preview)
  async getUpcomingInvoice(params: {
    customerId: string;
    subscriptionId?: string;
    subscriptionItems?: any;
  }): Promise<Stripe.Invoice> {
    return await this.stripe.invoices
      .list({
        customer: params.customerId,
        subscription: params.subscriptionId,
        limit: 1,
      })
      .then((invoices) => invoices.data[0]);
  }
}
