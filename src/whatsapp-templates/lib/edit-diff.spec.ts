import { otpSpecWith, specWith } from './__fixtures__/rules.fixtures';
import { editCountsTowardQuota } from './edit-diff';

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
