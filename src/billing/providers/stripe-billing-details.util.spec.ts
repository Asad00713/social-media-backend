import Stripe from 'stripe';
import {
  detailsOfStripeCustomer,
  rejectionOfStripeError,
  stripeTaxIdType,
} from './stripe-billing-details.util';
import { BillingDetailsRejectedError } from './payment-provider.interface';

describe('stripeTaxIdType', () => {
  it.each([
    ['DE', 'eu_vat'],
    ['FR', 'eu_vat'],
    ['GR', 'eu_vat'],
    ['GB', 'gb_vat'],
    ['US', 'us_ein'],
    ['AU', 'au_abn'],
    ['IN', 'in_gst'],
    ['AE', 'ae_trn'],
    ['CA', 'ca_bn'],
  ])('%s takes %s', (country, type) => {
    expect(stripeTaxIdType(country)).toBe(type);
  });

  it('reads the country case-insensitively', () => {
    expect(stripeTaxIdType('de')).toBe('eu_vat');
  });

  it('is null for a country with no single business tax ID here', () => {
    expect(stripeTaxIdType('PK')).toBeNull();
    expect(stripeTaxIdType('ZZ')).toBeNull();
  });
});

describe('detailsOfStripeCustomer', () => {
  const customer = (over: Record<string, unknown> = {}) =>
    ({
      id: 'cus_1',
      object: 'customer',
      name: 'Acme Ltd',
      email: 'billing@acme.test',
      address: {
        line1: '1 Main St',
        line2: null,
        city: 'London',
        state: null,
        postal_code: 'N1 1AA',
        country: 'GB',
      },
      tax_ids: {
        object: 'list',
        data: [{ type: 'gb_vat', value: 'GB123456789' }],
      },
      ...over,
    }) as unknown as Stripe.Customer;

  it('maps name, email, address and the tax ID', () => {
    expect(detailsOfStripeCustomer(customer())).toEqual({
      name: 'Acme Ltd',
      email: 'billing@acme.test',
      country: 'GB',
      address: {
        line1: '1 Main St',
        line2: null,
        city: 'London',
        state: null,
        postalCode: 'N1 1AA',
        country: 'GB',
      },
      taxId: 'GB123456789',
    });
  });

  it('has no address, country or tax ID when Stripe holds none', () => {
    const out = detailsOfStripeCustomer(
      customer({ address: null, tax_ids: { object: 'list', data: [] } }),
    );
    expect(out).toMatchObject({ address: null, country: null, taxId: null });
  });

  it('treats an address with no country as no address', () => {
    const out = detailsOfStripeCustomer(
      customer({ address: { line1: 'x', country: null } }),
    );
    expect(out.address).toBeNull();
  });
});

describe('rejectionOfStripeError', () => {
  const invalid = (raw: Record<string, unknown>) =>
    new Stripe.errors.StripeInvalidRequestError({
      type: 'invalid_request_error',
      message: 'bad',
      ...raw,
    } as never);

  it('pins a refused tax ID to the tax ID field', () => {
    const out = rejectionOfStripeError(
      invalid({ code: 'tax_id_invalid', message: 'Invalid value for eu_vat.' }),
    );
    expect(out).toBeInstanceOf(BillingDetailsRejectedError);
    expect(out).toMatchObject({
      field: 'taxId',
      detail: 'Invalid value for eu_vat.',
    });
  });

  it('pins an address parameter to the address', () => {
    expect(
      rejectionOfStripeError(invalid({ param: 'address[postal_code]' })),
    ).toMatchObject({ field: 'address' });
  });

  it('pins the name parameter to the name', () => {
    expect(rejectionOfStripeError(invalid({ param: 'name' }))).toMatchObject({
      field: 'name',
    });
  });

  it('leaves any other error alone', () => {
    expect(rejectionOfStripeError(new Error('socket hang up'))).toBeNull();
    expect(
      rejectionOfStripeError(
        new Stripe.errors.StripeAPIError({ message: 'down' } as never),
      ),
    ).toBeNull();
  });
});
