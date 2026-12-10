import Stripe from 'stripe';
import {
  BillingDetailsRejectedError,
  type BillingAddress,
  type BillingProfile,
} from './payment-provider.interface';

const EU_VAT_COUNTRIES = [
  'AT',
  'BE',
  'BG',
  'CY',
  'CZ',
  'DE',
  'DK',
  'EE',
  'ES',
  'FI',
  'FR',
  'GR',
  'HR',
  'HU',
  'IE',
  'IT',
  'LT',
  'LU',
  'LV',
  'MT',
  'NL',
  'PL',
  'PT',
  'RO',
  'SE',
  'SI',
  'SK',
] as const;

/**
 * The one business tax ID a country's invoices carry, as Stripe names it.
 *
 * Stripe will not create a tax ID without its `type`, and has no call that
 * infers it, while our dialog asks for the value only. This table covers the
 * countries where one type is THE business tax ID. Countries with several
 * (Canada's provincial PSTs, Malaysia's three) take the national one or are
 * left out; a country left out gets a clear refusal pinned to the field, never
 * a guess Stripe would then print on the invoice.
 */
const TAX_ID_TYPE: Readonly<Record<string, Stripe.TaxIdCreateParams.Type>> = {
  ...Object.fromEntries(EU_VAT_COUNTRIES.map((c) => [c, 'eu_vat' as const])),
  AE: 'ae_trn',
  AR: 'ar_cuit',
  AU: 'au_abn',
  BD: 'bd_bin',
  BH: 'bh_vat',
  BR: 'br_cnpj',
  CA: 'ca_bn',
  CH: 'ch_vat',
  CL: 'cl_tin',
  CO: 'co_nit',
  EG: 'eg_tin',
  GB: 'gb_vat',
  GE: 'ge_vat',
  HK: 'hk_br',
  ID: 'id_npwp',
  IL: 'il_vat',
  IN: 'in_gst',
  IS: 'is_vat',
  JP: 'jp_trn',
  KE: 'ke_pin',
  KR: 'kr_brn',
  LI: 'li_vat',
  MA: 'ma_vat',
  MX: 'mx_rfc',
  NG: 'ng_tin',
  NO: 'no_vat',
  NZ: 'nz_gst',
  OM: 'om_vat',
  PH: 'ph_tin',
  RS: 'rs_pib',
  SA: 'sa_vat',
  SG: 'sg_gst',
  TH: 'th_vat',
  TR: 'tr_tin',
  TW: 'tw_vat',
  UA: 'ua_vat',
  US: 'us_ein',
  VN: 'vn_tin',
  ZA: 'za_vat',
};

/** Stripe's tax ID type for a billing country, or null when we have none. */
export function stripeTaxIdType(
  country: string,
): Stripe.TaxIdCreateParams.Type | null {
  return TAX_ID_TYPE[country.toUpperCase()] ?? null;
}

/**
 * A Stripe customer (retrieved with `expand: ['tax_ids']`) as the settings
 * page's billing details. An address with no country is no address: every
 * invoice address needs one, and the dialog requires it.
 */
export function detailsOfStripeCustomer(
  customer: Stripe.Customer,
): NonNullable<BillingProfile['billingDetails']> {
  const a = customer.address;
  const address: BillingAddress | null = a?.country
    ? {
        line1: a.line1 ?? null,
        line2: a.line2 ?? null,
        city: a.city ?? null,
        state: a.state ?? null,
        postalCode: a.postal_code ?? null,
        country: a.country,
      }
    : null;
  return {
    name: customer.name ?? null,
    email: customer.email ?? null,
    country: address?.country ?? null,
    address,
    taxId: customer.tax_ids?.data[0]?.value ?? null,
  };
}

/**
 * Stripe refusing a value we sent, as the error the dialog pins to a field.
 * Null for anything else (network, auth, Stripe down), which the caller
 * rethrows unchanged.
 */
export function rejectionOfStripeError(
  err: unknown,
): BillingDetailsRejectedError | null {
  if (!(err instanceof Stripe.errors.StripeInvalidRequestError)) return null;
  const param = err.param ?? '';
  const field =
    err.code === 'tax_id_invalid' ||
    param.startsWith('tax_id') ||
    param === 'value'
      ? 'taxId'
      : param.startsWith('address')
        ? 'address'
        : param === 'name'
          ? 'name'
          : null;
  return new BillingDetailsRejectedError(field, err.message);
}
