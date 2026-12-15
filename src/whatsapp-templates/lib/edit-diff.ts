// Whether an edit of a Meta template goes to review and counts toward Meta's
// edit quota (spec §5.6.3). Hand-written: which TemplateSpec fields Meta
// reviews is specific to this product's own template contract.

import { isDeepStrictEqual } from 'node:util';
import type { TemplateSpec } from '../types/template-spec.types';

/**
 * The spec with the passcode fields Meta lets change freely blanked ("Edits
 * to this section won't require review or count towards edit limits"). A
 * JSON round trip first, so a key holding `undefined` equals a missing key,
 * as it does once the spec is stored.
 */
function reviewedPart(spec: TemplateSpec): unknown {
  const plain = JSON.parse(JSON.stringify(spec)) as TemplateSpec;
  if (plain.otp === null || typeof plain.otp !== 'object') return plain;
  return {
    ...plain,
    otp: {
      ...plain.otp,
      deliveryType: null,
      supportedApps: null,
      zeroTapTermsAccepted: null,
    },
  };
}

/**
 * `false` only when the two specs are equal once `otp.deliveryType`,
 * `otp.supportedApps` and `otp.zeroTapTermsAccepted` are blanked: such an
 * edit needs no review and costs no quota. Any other difference counts.
 */
export function editCountsTowardQuota(
  before: TemplateSpec,
  after: TemplateSpec,
): boolean {
  return !isDeepStrictEqual(reviewedPart(before), reviewedPart(after));
}
