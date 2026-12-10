/**
 * The ONE public serializer for channels. Every response that hands a
 * channel to a client goes through it: the channel routes, the Channels hub,
 * the channel page (PublicChannelsInterceptor on their controllers) and the
 * chatbot's channel tools. Server code - publishers, refresh jobs, connect
 * flows - keeps reading the full row; only what leaves for a client changes.
 *
 * A key is removed, at any depth, when its NAME reads as a secret
 * (SECRET_KEY). `metadata` is written by connect flows and by platforms, so
 * the rule works on names rather than on a list of today's keys: X's
 * oauthToken / oauthTokenSecret, a Facebook user token for ads, and
 * whatever a later connect flow stores are all caught. Top-level fields of
 * the channel response that match by name but carry no secret, and that the
 * frontend reads, are excepted (PUBLIC_TOP_LEVEL_KEYS). Nothing inside
 * `metadata` is excepted: the frontend reads only `profileUrl` and
 * `instanceUrl` there, neither of which matches.
 */

/** Key names that read as a secret (case-insensitive, anywhere in the name). */
const SECRET_KEY =
  /token|secret|passw(or)?d|pwd|refresh|access[-_]?key|api[-_]?key|private[-_]?key|session|cookie|signature|verifier|credential|jwt|bearer/i;

/**
 * Top-level channel fields that match SECRET_KEY by name but hold no secret,
 * and that the frontend reads: the token expiry (reconnect copy, health) and
 * the channel page's refresh cooldown (`refresh.nextAllowedAt`).
 */
const PUBLIC_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'tokenExpiresAt',
  'isTokenExpired',
  'hasRefreshToken',
  'refreshTokenExpiresInDays',
  'refresh',
]);

/** Deeper than any real response; anything below is dropped, not walked. */
const MAX_DEPTH = 32;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * A copy of `value` without any key whose name reads as a secret, at any
 * depth. Values that are not plain objects or arrays (strings, Dates...) are
 * returned as they are. The input is never changed.
 */
export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return undefined;
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, depth + 1));
  }
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) continue;
    out[key] = redactSecrets(item, depth + 1);
  }
  return out;
}

/** A channel row or response as a client may see it (a copy). */
export function toPublicChannel<T extends object>(channel: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(channel)) {
    if (SECRET_KEY.test(key) && !PUBLIC_TOP_LEVEL_KEYS.has(key)) continue;
    out[key] = redactSecrets(item, 1);
  }
  return out as T;
}

/** A channel row or a channel response: both carry these two fields. */
function isChannel(value: Record<string, unknown>): boolean {
  return typeof value.platform === 'string' && 'platformAccountId' in value;
}

/**
 * A response body with every channel in it passed through toPublicChannel:
 * a channel, a list of them, or one inside a wrapper (`{ channel, message }`,
 * the channel page's `{ channel, kpis, ... }`). Everything that is not a
 * channel is copied as it is.
 */
export function publicChannels(body: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return body;
  if (Array.isArray(body)) {
    return body.map((item) => publicChannels(item, depth + 1));
  }
  if (!isPlainObject(body)) return body;
  if (isChannel(body)) return toPublicChannel(body);
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(body)) {
    out[key] = publicChannels(item, depth + 1);
  }
  return out;
}
