import * as crypto from 'crypto';

/**
 * Verifying a Polar webhook's Standard Webhooks signature.
 *
 * Its own pure module, like `paddle-signature.util.ts`, because Polar's scheme
 * has four details that are each a way to get this silently wrong — and one of
 * them is a trap the official documentation itself leads you into.
 *
 * 1. The signed string is `${id}.${timestamp}.${rawBody}` — three parts,
 *    dot-separated, in that order. Signing the body alone rejects every real
 *    webhook, which looks exactly like a wrong secret.
 *
 * 2. **TWO key derivations exist and the right one depends on when the SECRET
 *    was generated, not when the endpoint was created.** Polar changed schemes
 *    at 8 September 2026, 00:00 UTC. Critically, "Reset Secret" on an old
 *    endpoint issues a NEW secret — so a pre-cutoff endpoint silently flips
 *    scheme on rotation, with the endpoint untouched. Pinning one scheme per
 *    endpoint therefore breaks at the next rotation, which is why this tries
 *    both keys and branches on no date at all. Polar's own current SDK does
 *    the same: there is no date check anywhere in its verifier.
 *
 * 3. **The legacy key is the RAW UTF-8 BYTES of the whole `whsec_…` string —
 *    there is NO base64 encoding step.** Polar's doc says to "base64-encode
 *    that string before you pass it to a Standard Webhooks library", and that
 *    instruction is correct ONLY for a third-party library that will
 *    base64-DECODE whatever it is handed: the encode exists purely to be
 *    undone. Hand-rolled, as here, following that sentence literally produces
 *    a key wrong by exactly one encoding layer, which rejects every webhook.
 *    Verified against `@polar-sh/sdk@1.4.0`'s own `hmacKeys()`.
 *
 * 4. `webhook-signature` can carry MORE THAN ONE signature, space-separated,
 *    during a secret rotation. Taking the first and ignoring the rest drops
 *    live traffic for the length of the rotation — the one window the
 *    repetition exists to cover. (Polar's docs never mention this; its code
 *    is unambiguous about it.)
 *
 * The result is a 2-key x N-signature matrix: accept if ANY key verifies ANY
 * signature.
 */

export const POLAR_WEBHOOK_SECRET_ENV = 'POLAR_WEBHOOK_SECRET';

/**
 * How far a signature's timestamp may be from our clock, in EITHER direction.
 *
 * 300 seconds, which is what Polar's own SDK enforces
 * (`webhookToleranceSeconds = 300`) and what their docs state: "The SDKs
 * reject timestamps more than 5 minutes off."
 *
 * Both directions matter. A FUTURE timestamp is as much a sign of a forged
 * header as an old one, and the SDK rejects "too new" separately from "too
 * old". It also happens to match what the Paddle util settled on for the
 * same reason — Railway cold starts and rolling deploys put legitimate
 * deliveries past a tighter window.
 */
export const POLAR_SIGNATURE_MAX_AGE_SECONDS = 300;

/** The Standard Webhooks headers, lower-cased. */
export const POLAR_SIGNATURE_HEADERS = {
  id: 'webhook-id',
  timestamp: 'webhook-timestamp',
  signature: 'webhook-signature',
} as const;

export interface VerifyResult {
  ok: boolean;
  /** Why it failed, for the log. Never shown to a caller over HTTP. */
  reason?: 'no-secret' | 'malformed' | 'stale' | 'mismatch';
}

/**
 * The HMAC keys to try, in order.
 *
 * Ported from `@polar-sh/sdk@1.4.0`'s `hmacKeys()`:
 *
 * - Key 1 (Polar's original scheme): the raw UTF-8 bytes of the FULL secret,
 *   `whsec_` prefix included. No encoding, no decoding.
 * - Key 2 (Standard Webhooks): the prefix STRIPPED, then base64-DECODED.
 *
 * Key 2 is skipped when the remainder is not valid base64, decodes to
 * nothing, or equals key 1 — the same three guards the SDK applies, so a
 * secret that is not base64 at all does not produce a bogus second candidate.
 *
 * Exported so the spec can assert both derivations directly rather than only
 * through a successful verification, which would pass if either one worked.
 */
export function polarHmacKeys(secret: string): Buffer[] {
  const utf8Key = Buffer.from(secret, 'utf8');
  const keys: Buffer[] = [utf8Key];

  const remainder = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  const decoded = decodeBase64(remainder);

  if (decoded && decoded.length > 0 && !decoded.equals(utf8Key)) {
    keys.push(decoded);
  }

  return keys;
}

/** The exact string Polar signs: id, timestamp, raw body — dot-separated. */
export function polarSignedPayload(
  id: string,
  timestampSeconds: number,
  rawBody: Buffer,
): Buffer {
  // `Math.floor`, matching the SDK: the INTEGER timestamp is what was signed,
  // so a header carrying "1764...0.0" must not be re-rendered with its
  // fractional part or the HMAC differs.
  return Buffer.concat([
    Buffer.from(`${id}.${Math.floor(timestampSeconds)}.`, 'utf8'),
    rawBody,
  ]);
}

/**
 * Whether this body really came from Polar.
 *
 * Fails CLOSED on every uncertainty, including a missing secret: an
 * unverified billing webhook can cancel a subscription or mark an account
 * paid, so trusting one because the server is misconfigured is worse than
 * dropping it and letting Polar retry.
 *
 * `rawBody` must be the bytes as received. Re-serialised JSON will not match
 * even when it parses to the same object — key order and whitespace are part
 * of what was signed. Polar's own troubleshooting says it plainly: "Pass the
 * raw body, byte for byte. Parsing and re-serializing the JSON changes it."
 *
 * Headers are accepted as a bag and lower-cased here rather than read
 * individually, because HTTP header case is not guaranteed and the SDK
 * normalises for the same reason.
 */
export function verifyPolarSignature(
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  secret: string | undefined | null,
  now: Date = new Date(),
): VerifyResult {
  if (!secret) return { ok: false, reason: 'no-secret' };

  const lower: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    // A repeated header arrives as an array; the first value is the one the
    // signature was built with.
    lower[key.toLowerCase()] = Array.isArray(value) ? (value[0] ?? '') : value;
  }

  const id = lower[POLAR_SIGNATURE_HEADERS.id];
  const rawTimestamp = lower[POLAR_SIGNATURE_HEADERS.timestamp];
  const signatureHeader = lower[POLAR_SIGNATURE_HEADERS.signature];

  if (!id || !rawTimestamp || !signatureHeader) {
    return { ok: false, reason: 'malformed' };
  }

  const timestamp = Number(rawTimestamp);
  if (!Number.isFinite(timestamp)) return { ok: false, reason: 'malformed' };

  // Seconds, not milliseconds — Polar states the unit outright, and its SDK
  // compares against `Date.now() / 1000`. Reading it as milliseconds makes
  // every real timestamp look ~55 years stale.
  const nowSeconds = now.getTime() / 1000;
  if (timestamp < nowSeconds - POLAR_SIGNATURE_MAX_AGE_SECONDS) {
    return { ok: false, reason: 'stale' };
  }
  if (timestamp > nowSeconds + POLAR_SIGNATURE_MAX_AGE_SECONDS) {
    return { ok: false, reason: 'stale' };
  }

  const signed = polarSignedPayload(id, timestamp, rawBody);
  const keys = polarHmacKeys(secret);

  // EVERY signature against EVERY key. Both loops are load-bearing: the outer
  // one covers a secret rotation (two signatures), the inner one covers the
  // scheme cutoff (two keys).
  for (const versioned of signatureHeader.split(' ')) {
    const comma = versioned.indexOf(',');
    if (comma <= 0) continue;
    const version = versioned.slice(0, comma);
    const encoded = versioned.slice(comma + 1);

    // Unknown versions are SKIPPED, not rejected. That is what lets Polar
    // introduce a `v2` alongside `v1` without breaking this verifier.
    if (version !== 'v1' || !encoded) continue;

    const received = decodeBase64(encoded);
    if (!received) continue;

    for (const key of keys) {
      const expected = crypto
        .createHmac('sha256', key)
        .update(signed)
        .digest();

      // `timingSafeEqual` THROWS on a length mismatch rather than returning
      // false, so the lengths are compared first.
      if (received.length !== expected.length) continue;
      if (crypto.timingSafeEqual(expected, received)) return { ok: true };
    }
  }

  return { ok: false, reason: 'mismatch' };
}

/**
 * Base64 to bytes, or null.
 *
 * Node's `Buffer.from(…, 'base64')` does not throw on invalid input — it
 * silently ignores the bad characters — so a round-trip check is what makes
 * "is this actually base64" answerable. Without it, a non-base64 secret
 * remainder would produce a garbage second HMAC key that can never match, and
 * a malformed signature would be compared instead of skipped.
 */
function decodeBase64(value: string): Buffer | null {
  if (!value) return null;
  const buf = Buffer.from(value, 'base64');
  if (buf.length === 0) return null;
  // Padding is normalised before comparing: a correctly-decoded value can
  // re-encode with different `=` padding than it arrived with.
  const normalise = (s: string): string => s.replace(/=+$/, '');
  if (normalise(buf.toString('base64')) !== normalise(value)) return null;
  return buf;
}
