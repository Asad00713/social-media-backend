import * as crypto from 'crypto';
import {
  POLAR_SIGNATURE_MAX_AGE_SECONDS,
  polarHmacKeys,
  polarSignedPayload,
  verifyPolarSignature,
} from './polar-signature.util';

const BODY = Buffer.from('{"type":"subscription.updated","data":{"id":"sub_1"}}');
const ID = 'wh_01test';
const NOW = new Date('2026-11-25T12:00:00.000Z');
const TS = Math.floor(NOW.getTime() / 1000);

/**
 * Scheme A — Polar's ORIGINAL derivation: the HMAC key is the raw UTF-8 bytes
 * of the whole `whsec_…` string, prefix included. Every secret issued before
 * 8 September 2026 00:00 UTC verifies only this way.
 */
const SECRET_LEGACY = 'whsec_polar~legacy~secret~not~base64!!';

/**
 * Scheme B — Standard Webhooks: the prefix is STRIPPED and the remainder
 * base64-DECODED. Every secret issued after the cutoff, and every secret a
 * pre-cutoff endpoint gets from "Reset Secret", verifies only this way.
 */
const SECRET_SW_RAW = Buffer.from('polar-standard-webhooks-key-32b!', 'utf8');
const SECRET_SW = `whsec_${SECRET_SW_RAW.toString('base64')}`;

/**
 * The signature is built with `crypto.createHmac` here, from the key the
 * scheme under test derives BY HAND, and never by calling `polarHmacKeys` or
 * the verifier. A spec that asked the implementation for its own expected
 * value would pass just as happily with the algorithm wrong.
 */
function signWith(key: Buffer | string, id: string, ts: number, body: Buffer) {
  return crypto
    .createHmac('sha256', key)
    .update(Buffer.concat([Buffer.from(`${id}.${ts}.`, 'utf8'), body]))
    .digest('base64');
}

/** Scheme A signature: key is the full secret string's UTF-8 bytes. */
function signLegacy(id = ID, ts = TS, body = BODY, secret = SECRET_LEGACY) {
  return signWith(Buffer.from(secret, 'utf8'), id, ts, body);
}

/** Scheme B signature: key is the prefix-stripped, base64-decoded secret. */
function signStandard(id = ID, ts = TS, body = BODY, raw = SECRET_SW_RAW) {
  return signWith(raw, id, ts, body);
}

function headers(
  signature: string,
  id: string | string[] = ID,
  ts: string | string[] = String(TS),
): Record<string, string | string[] | undefined> {
  return {
    'webhook-id': id,
    'webhook-timestamp': ts,
    'webhook-signature': `v1,${signature}`,
  };
}

describe('polarHmacKeys', () => {
  it('derives TWO keys from a base64 secret, UTF-8 bytes first', () => {
    // The order is the contract: key 1 is the legacy scheme, key 2 the
    // Standard Webhooks one. Deriving only one of them silently rejects every
    // production webhook from the other side of the September 2026 cutoff —
    // and because "Reset Secret" on an old endpoint issues a post-cutoff
    // secret, that failure arrives on a rotation nobody thinks changed
    // anything.
    const keys = polarHmacKeys(SECRET_SW);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toEqual(Buffer.from(SECRET_SW, 'utf8'));
    expect(keys[1]).toEqual(SECRET_SW_RAW);
  });

  it('derives ONE key when the remainder is not valid base64', () => {
    // `Buffer.from(x, 'base64')` never throws — it drops the characters it
    // does not recognise — so without a round-trip check a plain-text secret
    // would yield a garbage second candidate that can never match. Harmless
    // here, but it doubles the HMAC work on every request and makes a real
    // mismatch unreadable in a log.
    expect(polarHmacKeys(SECRET_LEGACY)).toEqual([
      Buffer.from(SECRET_LEGACY, 'utf8'),
    ]);
  });

  it('derives ONE key when the remainder decodes to nothing', () => {
    // A secret that is the bare prefix, or prefix plus padding, decodes empty.
    // A zero-length HMAC key is a legal key, so pushing it would add a second
    // candidate that matches only an attacker who knows the secret is broken.
    expect(polarHmacKeys('whsec_')).toEqual([Buffer.from('whsec_', 'utf8')]);
    expect(polarHmacKeys('whsec_=')).toEqual([Buffer.from('whsec_=', 'utf8')]);
  });

  it('never repeats key 1 as key 2', () => {
    // The de-duplication guard, asserted as the invariant rather than through
    // a contrived input: base64 shrinks 4 bytes to 3, so a decoded remainder
    // can never equal the full secret string's bytes. Any input that produced
    // two identical keys would mean the derivation had changed shape.
    for (const secret of [
      SECRET_SW,
      SECRET_LEGACY,
      'AA==',
      SECRET_SW_RAW.toString('base64'),
    ]) {
      const keys = polarHmacKeys(secret);
      const unique = new Set(keys.map((k) => k.toString('hex')));
      expect(unique.size).toBe(keys.length);
    }
  });
});

describe('polarSignedPayload', () => {
  it('is id, timestamp and the RAW body, dot-separated in that order', () => {
    expect(polarSignedPayload('wh_1', 1764000000, Buffer.from('{"a":1}'))).toEqual(
      Buffer.from('wh_1.1764000000.{"a":1}'),
    );
  });

  it('preserves bytes a re-serialisation would change', () => {
    // Key order and whitespace are part of what was signed, which is why the
    // route must hand over `req.rawBody` and never a parsed-then-stringified
    // object.
    const raw = Buffer.from('{ "b":2,  "a":1 }');
    expect(polarSignedPayload('wh_1', 1, raw).toString()).toBe(
      'wh_1.1.{ "b":2,  "a":1 }',
    );
  });

  it('floors a fractional timestamp rather than rendering it', () => {
    // The INTEGER timestamp is what Polar signed. Re-rendering the fractional
    // part would change the signed string and so the HMAC.
    expect(polarSignedPayload('wh_1', 1764000000.9, Buffer.alloc(0)).toString()).toBe(
      'wh_1.1764000000.',
    );
  });
});

describe('verifyPolarSignature', () => {
  it('accepts scheme A: the key is the FULL secret string as UTF-8 bytes', () => {
    // Half of the whole point of this verifier. A pre-cutoff secret is used
    // literally — `whsec_` prefix and all, no encoding, no decoding.
    expect(
      verifyPolarSignature(BODY, headers(signLegacy()), SECRET_LEGACY, NOW),
    ).toEqual({ ok: true });
  });

  it('accepts scheme B: the key is the prefix STRIPPED and base64-DECODED', () => {
    // The other half. Supporting only one scheme rejects every live webhook
    // from the other era, and the symptom is indistinguishable from a wrong
    // secret — which sends you to rotate a secret that was correct, flipping
    // the endpoint to the scheme you do not support.
    expect(
      verifyPolarSignature(BODY, headers(signStandard()), SECRET_SW, NOW),
    ).toEqual({ ok: true });
  });

  it('accepts BOTH schemes for one base64-shaped secret', () => {
    // The pair above each use a secret that only yields the key they need, so
    // between them they would still pass with one derivation missing and the
    // other falling back. This secret is base64, so it yields both keys at
    // once — and the same body verifies whichever scheme signed it. That is
    // the real production situation: the secret's shape does not tell you
    // which era it came from, which is why the verifier branches on no date
    // and tries both.
    expect(
      verifyPolarSignature(
        BODY,
        headers(signWith(Buffer.from(SECRET_SW, 'utf8'), ID, TS, BODY)),
        SECRET_SW,
        NOW,
      ),
    ).toEqual({ ok: true });
    expect(
      verifyPolarSignature(BODY, headers(signStandard()), SECRET_SW, NOW),
    ).toEqual({ ok: true });
  });

  it('does NOT accept a key that was base64-ENCODED, as the docs say to', () => {
    // Polar's documentation tells you to base64-encode the secret before
    // handing it to a Standard Webhooks library. That is correct ONLY because
    // such a library base64-DECODES whatever it is given: the encode exists
    // purely to be undone. Followed literally in a hand-rolled verifier, it
    // produces a key wrong by exactly one encoding layer and rejects
    // everything. This test is the only thing standing between that sentence
    // and a dead webhook endpoint.
    const docsKey = Buffer.from(SECRET_LEGACY, 'utf8').toString('base64');
    expect(
      verifyPolarSignature(
        BODY,
        headers(signWith(docsKey, ID, TS, BODY)),
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('rejects when the body ALONE was signed, not id.timestamp.body', () => {
    // The commonest way to get this wrong. It fails EVERY real webhook, which
    // looks exactly like a bad secret.
    const bodyOnly = crypto
      .createHmac('sha256', Buffer.from(SECRET_LEGACY, 'utf8'))
      .update(BODY)
      .digest('base64');
    expect(
      verifyPolarSignature(BODY, headers(bodyOnly), SECRET_LEGACY, NOW),
    ).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('accepts an integer timestamp sent with a trailing ".0"', () => {
    // The shape Polar's SDK produces when it renders a float-typed
    // timestamp. Harmless on its own — `Number('1764000000.0')` is already
    // the integer, so this alone does NOT prove the floor exists; the test
    // below is the one that does. Kept because this is the literal header a
    // real delivery arrives with.
    expect(
      verifyPolarSignature(
        BODY,
        headers(signLegacy(), ID, `${TS}.0`),
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: true });
  });

  it('FLOORS a genuinely fractional timestamp before signing', () => {
    // The assertion that pins `Math.floor`. The INTEGER timestamp is what
    // Polar signed, so a header of `…000.7` must still be rendered `…000` in
    // the signed string. Interpolating the parsed number straight back in
    // would produce `…000.7` and a different HMAC — rejecting a delivery that
    // is entirely well-formed, and looking like a wrong secret while doing
    // it. A `.0` header cannot catch this, because `Number` discards that
    // fraction before the floor is ever reached.
    expect(
      verifyPolarSignature(
        BODY,
        headers(signLegacy(ID, TS), ID, `${TS}.7`),
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: true });
  });

  it('accepts when the SECOND of two space-separated signatures matches', () => {
    // During a secret rotation Polar signs with both the old and the new
    // secret and sends both, space-separated. Taking the first and ignoring
    // the rest drops live traffic for exactly the window the repetition
    // exists to cover.
    const other = signWith('some-other-secret', ID, TS, BODY);
    expect(
      verifyPolarSignature(
        BODY,
        {
          ...headers(signLegacy()),
          'webhook-signature': `v1,${other} v1,${signLegacy()}`,
        },
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: true });
  });

  it('accepts when the FIRST of two signatures matches', () => {
    // Both orders, because which side of the rotation lands first is not ours
    // to choose, and a loop that returned on the first non-match rather than
    // the first match would pass the test above and fail this one.
    const other = signWith('some-other-secret', ID, TS, BODY);
    expect(
      verifyPolarSignature(
        BODY,
        {
          ...headers(signLegacy()),
          'webhook-signature': `v1,${signLegacy()} v1,${other}`,
        },
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: true });
  });

  it('SKIPS an unknown version rather than rejecting the delivery', () => {
    // What lets Polar introduce a `v2` alongside `v1` without taking this
    // endpoint down. A verifier that failed on the first unrecognised version
    // would break on a change designed to be backwards-compatible.
    expect(
      verifyPolarSignature(
        BODY,
        {
          ...headers(signLegacy()),
          'webhook-signature': `v2,ZGVhZGJlZWY= v1,${signLegacy()}`,
        },
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: true });
  });

  it('rejects when a v2 signature is the ONLY one offered', () => {
    // Skipping is not the same as trusting. With nothing we can check, the
    // answer is no — an unverifiable billing webhook must not be honoured
    // because its version is from the future.
    expect(
      verifyPolarSignature(
        BODY,
        { ...headers(signLegacy()), 'webhook-signature': 'v2,ZGVhZGJlZWY=' },
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('skips a non-base64 v1 signature without throwing', () => {
    // `timingSafeEqual` THROWS on a length mismatch instead of returning
    // false, so a garbage signature alongside a good one would 500 the route
    // — and a 500 is a Polar retry storm, not a rejection.
    expect(
      verifyPolarSignature(
        BODY,
        {
          ...headers(signLegacy()),
          'webhook-signature': `v1,not~valid~base64!! v1,${signLegacy()}`,
        },
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: true });
  });

  it('skips an entry with no comma at all', () => {
    expect(
      verifyPolarSignature(
        BODY,
        {
          ...headers(signLegacy()),
          'webhook-signature': `garbage v1,${signLegacy()}`,
        },
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: true });
  });

  it('accepts a timestamp exactly at the tolerance boundary', () => {
    // 300 seconds, matching Polar's own SDK. The boundary itself is inclusive
    // because Railway cold starts and rolling deploys put legitimate
    // deliveries right up against it, and a webhook rejected for age is a
    // subscription whose state never lands.
    const ts = TS - POLAR_SIGNATURE_MAX_AGE_SECONDS;
    expect(
      verifyPolarSignature(
        BODY,
        headers(signLegacy(ID, ts), ID, String(ts)),
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: true });
  });

  it('rejects a timestamp beyond the tolerance as stale', () => {
    const ts = TS - POLAR_SIGNATURE_MAX_AGE_SECONDS - 1;
    expect(
      verifyPolarSignature(
        BODY,
        headers(signLegacy(ID, ts), ID, String(ts)),
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'stale' });
  });

  it('rejects a timestamp from the FUTURE too', () => {
    // A clock that is ahead is as much a sign of a forged header as an old
    // one, and Polar's SDK rejects "too new" separately from "too old". A
    // one-sided check would let a replay be dated forward indefinitely.
    const ts = TS + POLAR_SIGNATURE_MAX_AGE_SECONDS + 1;
    expect(
      verifyPolarSignature(
        BODY,
        headers(signLegacy(ID, ts), ID, String(ts)),
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'stale' });
  });

  it('fails CLOSED with no secret configured, before any comparison', () => {
    // An unverified billing webhook can cancel a subscription or mark an
    // account paid. Dropping it and letting Polar retry is strictly safer
    // than trusting it because the server is misconfigured.
    expect(
      verifyPolarSignature(BODY, headers(signLegacy()), '', NOW),
    ).toEqual({ ok: false, reason: 'no-secret' });
    expect(
      verifyPolarSignature(BODY, headers(signLegacy()), undefined, NOW),
    ).toEqual({ ok: false, reason: 'no-secret' });
    expect(
      verifyPolarSignature(BODY, headers(signLegacy()), null, NOW),
    ).toEqual({ ok: false, reason: 'no-secret' });
  });

  it('rejects a delivery missing ANY ONE of the three headers', () => {
    // All three are inputs to the signed string, so a missing one is not a
    // mismatch to log and move past — there is nothing to verify. Reported as
    // `malformed` so a header-stripping proxy reads differently in the log
    // from a wrong secret.
    const full = headers(signLegacy());
    for (const key of [
      'webhook-id',
      'webhook-timestamp',
      'webhook-signature',
    ]) {
      const missing = { ...full, [key]: undefined };
      expect(verifyPolarSignature(BODY, missing, SECRET_LEGACY, NOW)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
  });

  it('rejects a non-numeric timestamp as malformed, not stale', () => {
    // `Number('abc')` is NaN, and every comparison against NaN is false — so
    // without the finite check a garbage timestamp would sail past the
    // tolerance window entirely and be judged on its HMAC alone.
    expect(
      verifyPolarSignature(
        BODY,
        headers(signLegacy(), ID, 'not-a-number'),
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'malformed' });
  });

  it('rejects a signature made with another secret', () => {
    expect(
      verifyPolarSignature(
        BODY,
        headers(signWith('whsec_wrong~secret', ID, TS, BODY)),
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('reads the headers whatever their case', () => {
    // HTTP header case is not guaranteed, and a framework or proxy may hand
    // them over title-cased. Reading `webhook-id` literally off the bag would
    // make every delivery look like it arrived with no headers at all.
    expect(
      verifyPolarSignature(
        BODY,
        {
          'Webhook-Id': ID,
          'WEBHOOK-TIMESTAMP': String(TS),
          'Webhook-Signature': `v1,${signLegacy()}`,
        },
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: true });
  });

  it('rejects a body that changed by one byte', () => {
    const tampered = Buffer.from(
      BODY.toString().replace('updated', 'canceled'),
    );
    expect(
      verifyPolarSignature(
        tampered,
        headers(signLegacy()),
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('rejects a signature bound to a DIFFERENT webhook id', () => {
    // The id is in the signed string precisely so one delivery's signature
    // cannot be lifted onto another's body.
    expect(
      verifyPolarSignature(
        BODY,
        headers(signLegacy('wh_other'), ID),
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('uses the FIRST value of a repeated header', () => {
    // A repeated header arrives as an array. The signature was built with one
    // value, and Node puts the first one received at index 0; joining the
    // array or taking the last would verify nothing that was actually signed.
    expect(
      verifyPolarSignature(
        BODY,
        headers(signLegacy(), [ID, 'wh_injected'], [String(TS), '0']),
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: true });
  });

  it('verifies an empty body rather than crashing on it', () => {
    const empty = Buffer.alloc(0);
    expect(
      verifyPolarSignature(
        empty,
        headers(signLegacy(ID, TS, empty)),
        SECRET_LEGACY,
        NOW,
      ),
    ).toEqual({ ok: true });
  });
});
