import { otpSpecWith, specWith } from './__fixtures__/rules.fixtures';
import { clearsValidity, editCountsTowardQuota } from './edit-diff';

const APP = { packageName: 'com.daybreak.app', signatureHash: 'K8a/AZ3cl2d' };

describe('editCountsTowardQuota', () => {
  it('only otp.deliveryType COPY_CODE → ONE_TAP plus its apps: false (no review, no quota)', () => {
    const before = otpSpecWith({
      deliveryType: 'COPY_CODE',
      supportedApps: [],
    });
    const after = otpSpecWith({
      deliveryType: 'ONE_TAP',
      supportedApps: [APP],
    });
    expect(editCountsTowardQuota(before, after)).toBe(false);
  });

  it('only otp.zeroTapTermsAccepted: false', () => {
    expect(
      editCountsTowardQuota(
        otpSpecWith({ deliveryType: 'ZERO_TAP', supportedApps: [APP] }),
        otpSpecWith({
          deliveryType: 'ZERO_TAP',
          supportedApps: [APP],
          zeroTapTermsAccepted: true,
        }),
      ),
    ).toBe(false);
  });

  it('otp.codeExpirationMinutes: true', () => {
    expect(
      editCountsTowardQuota(
        otpSpecWith({ codeExpirationMinutes: 10 }),
        otpSpecWith({ codeExpirationMinutes: 15 }),
      ),
    ).toBe(true);
  });

  it('the body text: true', () => {
    expect(
      editCountsTowardQuota(
        specWith(),
        specWith({ body: { text: 'Fresh beans every Sunday. Reply STOP.' } }),
      ),
    ).toBe(true);
  });

  it('a delivery-type change together with a counted change: true', () => {
    expect(
      editCountsTowardQuota(
        otpSpecWith({ deliveryType: 'COPY_CODE' }),
        otpSpecWith({
          deliveryType: 'ONE_TAP',
          supportedApps: [APP],
          addSecurityRecommendation: false,
        }),
      ),
    ).toBe(true);
  });

  it('the same spec with keys in another order (as stored jsonb returns it): false', () => {
    const before = specWith();
    const reordered = JSON.parse(
      JSON.stringify(Object.fromEntries(Object.entries(before).reverse())),
    );
    expect(editCountsTowardQuota(before, reordered)).toBe(false);
  });
});

describe('clearsValidity', () => {
  const utility = (ttlSeconds: number | null) =>
    specWith({ category: 'UTILITY', ttlSeconds });

  it('a stored validity that the new spec drops: true', () => {
    expect(clearsValidity(utility(600), utility(null))).toBe(true);
    expect(
      clearsValidity(otpSpecWith(), { ...otpSpecWith(), ttlSeconds: null }),
    ).toBe(true);
  });

  it('a changed or kept validity, or none either side: false', () => {
    expect(clearsValidity(utility(600), utility(3600))).toBe(false);
    expect(clearsValidity(utility(600), utility(600))).toBe(false);
    expect(clearsValidity(utility(null), utility(null))).toBe(false);
    expect(clearsValidity(utility(null), utility(600))).toBe(false);
  });

  it('a Marketing spec carries no validity to clear', () => {
    expect(
      clearsValidity(
        specWith({ ttlSeconds: 600 }),
        specWith({ ttlSeconds: null }),
      ),
    ).toBe(false);
  });

  it('a stored spec that fails the shape check is never a clear', () => {
    expect(clearsValidity({ junk: true }, utility(null))).toBe(false);
  });
});
