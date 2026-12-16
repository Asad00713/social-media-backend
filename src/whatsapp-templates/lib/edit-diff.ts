// Whether an edit of a Meta template goes to review and counts toward Meta's
// edit quota (spec §5.6.3). Hand-written: which TemplateSpec fields Meta
// reviews is specific to this product's own template contract.

import { isDeepStrictEqual } from 'node:util';
import { checkSpecShape } from '../spec/spec-shape';
import { compileSpec, type MediaHandles } from '../spec/whatsapp-template-spec';
import type { MediaRef, TemplateSpec } from '../types/template-spec.types';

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

/**
 * Which sample a media slot holds, as a stand-in for the handle Meta would
 * get: a swapped sample is a new example for Meta's review, so it must make
 * the two bodies differ even though no handle exists yet.
 */
function sampleMarker(ref: MediaRef | null): string {
  if (ref === null) return '';
  switch (ref.source) {
    case 'upload':
      return `upload:${ref.r2Key}`;
    case 'library':
      return `library:${ref.mediaItemId}`;
    case 'meta':
      return `meta:${ref.url}`;
  }
}

function sampleMarkers(spec: TemplateSpec): MediaHandles {
  const header =
    spec.header !== null && 'sample' in spec.header
      ? sampleMarker(spec.header.sample)
      : undefined;
  const cards = spec.carousel?.cards.map((c) => sampleMarker(c.header.sample));
  return {
    ...(header !== undefined && { header }),
    ...(cards !== undefined && { cards }),
  };
}

/** The body Meta would receive, as JSON; null when it cannot be compiled. */
function metaBodyOf(spec: TemplateSpec): unknown {
  try {
    return JSON.parse(
      JSON.stringify(compileSpec(spec, sampleMarkers(spec))),
    ) as unknown;
  } catch {
    return null;
  }
}

/**
 * `true` when an edit changes nothing Meta receives: `compileSpec` of the
 * stored spec (shape-checked first) equals `compileSpec` of the new one, the
 * samples compared by identity. Such an edit (`variables[].fillFrom`,
 * `whenSending`, `categoryHintDismissedFor`, …) is saved locally only: no
 * Meta call, no quota, no status change. A stored spec that fails the shape
 * check, or either spec that cannot be compiled, is never "unchanged".
 */
export function metaBodyUnchanged(
  stored: unknown,
  next: TemplateSpec,
): boolean {
  const shape = checkSpecShape(stored);
  if (!shape.ok) return false;
  const before = metaBodyOf(shape.spec);
  const after = metaBodyOf(next);
  return before !== null && after !== null && isDeepStrictEqual(before, after);
}

/** The validity Meta would receive for a spec; null when it carries none. */
function ttlOf(spec: TemplateSpec): number | null | undefined {
  try {
    const ttl = compileSpec(spec, sampleMarkers(spec)).message_send_ttl_seconds;
    return typeof ttl === 'number' ? ttl : null;
  } catch {
    return undefined;
  }
}

/**
 * `true` when the stored spec sends Meta a validity and the new one does not.
 * Meta's edit call keeps its value when none is sent, so such an edit would
 * spend a review and quota and change nothing: it is refused instead. A stored
 * spec that fails the shape check, or either spec that cannot be compiled, is
 * never a clear (the other checks report those).
 */
export function clearsValidity(stored: unknown, next: TemplateSpec): boolean {
  const shape = checkSpecShape(stored);
  if (!shape.ok) return false;
  const before = ttlOf(shape.spec);
  const after = ttlOf(next);
  return typeof before === 'number' && after === null;
}
