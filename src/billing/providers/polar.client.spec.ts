import { InternalServerErrorException } from '@nestjs/common';
import {
  POLAR_API_BASE_ENV,
  POLAR_API_KEY_ENV,
  PolarClient,
  PolarValidationError,
} from './polar.client';

function respond(status: number, body: unknown) {
  return jest.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

describe('PolarClient', () => {
  const env = { ...process.env };
  let fetchMock: jest.Mock;

  beforeEach(() => {
    process.env[POLAR_API_BASE_ENV] = 'https://sandbox-api.polar.test';
    process.env[POLAR_API_KEY_ENV] = 'org_key';
  });
  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  function stubFetch(mock: jest.Mock) {
    fetchMock = mock;
    jest.spyOn(global, 'fetch').mockImplementation(mock);
  }

  function authHeaderOfCall(): string {
    const init = (fetchMock.mock.calls[0] as [string, RequestInit])[1];
    return (init.headers as Record<string, string>).Authorization;
  }

  it('sends the organization key by default', async () => {
    stubFetch(respond(200, { id: 'x' }));
    await new PolarClient().patch('v1/customers/c1', { name: 'A' });
    expect(authHeaderOfCall()).toBe('Bearer org_key');
  });

  it('sends the CUSTOMER token, not the organization key, on patchAsCustomer', async () => {
    // The customer-portal routes reject the org key; sending it there would
    // be a 401 that reads as a bad POLAR_API_KEY.
    stubFetch(respond(200, {}));
    await new PolarClient().patchAsCustomer(
      'v1/customer-portal/customers/me',
      { billing_name: 'A' },
      'cust_tok',
    );
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://sandbox-api.polar.test/v1/customer-portal/customers/me',
    );
    expect(init.method).toBe('PATCH');
    expect(authHeaderOfCall()).toBe('Bearer cust_tok');
  });

  it('throws PolarValidationError with the per-field entries on a 422', async () => {
    stubFetch(
      respond(422, {
        detail: [
          { loc: ['body', 'tax_id'], msg: 'Invalid tax ID', type: 'x' },
          { msg: 'no loc' },
        ],
      }),
    );
    const err = (await new PolarClient()
      .patchAsCustomer('v1/customer-portal/customers/me', {}, 't')
      .catch((e: unknown) => e)) as PolarValidationError;

    expect(err).toBeInstanceOf(PolarValidationError);
    // Still a 500 to a caller that does not catch it.
    expect(err).toBeInstanceOf(InternalServerErrorException);
    expect(err.fields).toEqual([
      { loc: ['body', 'tax_id'], msg: 'Invalid tax ID' },
    ]);
    expect(err.message).toMatch(/tax_id: Invalid tax ID/);
  });

  it('keeps a non-422 failure a plain error', async () => {
    stubFetch(respond(500, { detail: 'boom' }));
    const err = await new PolarClient()
      .patch('v1/customers/c1', {})
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InternalServerErrorException);
    expect(err).not.toBeInstanceOf(PolarValidationError);
  });
});
