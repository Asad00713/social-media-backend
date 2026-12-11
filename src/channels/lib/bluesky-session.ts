/**
 * When to refresh a Bluesky session.
 *
 * Bluesky's `accessJwt` lives about two hours and is renewed with
 * `com.atproto.server.refreshSession`. Freshness used to be judged from the
 * channel row's `updatedAt`, read as "when we last refreshed". It is not: the
 * inbox poll rewrites `updatedAt` every 30 seconds for every Bluesky channel,
 * so the token always looked fresh, the refresh never fired, the token died,
 * and the profile snapshot (which uses the stored token as-is) flipped the
 * channel to expired.
 *
 * The JWT carries its own expiry, so that is the clock. The payload is read,
 * not verified: this decides only when to ask Bluesky for a new token, and
 * Bluesky verifies the token itself on every call.
 *
 * Deliberately NOT stored in `tokenExpiresAt`: `TokenRefreshScheduler` would
 * then hand the row to the generic OAuth refresher, which cannot refresh
 * Bluesky and would mark the channel expired.
 */

/** Refresh when the access JWT has less than this left (or has expired). */
export const BLUESKY_REFRESH_WITHIN_MS = 30 * 60 * 1000;

/** The JWT's `exp` in ms, or null when it cannot be read. */
function jwtExpiryMs(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1], 'base64url').toString('utf8'),
    ) as { exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

/**
 * True when the access JWT expires within `BLUESKY_REFRESH_WITHIN_MS`, has
 * expired, or cannot be decoded. An unreadable token is refreshed rather than
 * trusted: a needless refresh costs one call, a wrong "still fine" costs the
 * channel.
 */
export function blueskyAccessJwtNeedsRefresh(
  accessJwt: string,
  now: number = Date.now(),
): boolean {
  const expiresAt = jwtExpiryMs(accessJwt);
  if (expiresAt === null) return true;
  return expiresAt - now <= BLUESKY_REFRESH_WITHIN_MS;
}
