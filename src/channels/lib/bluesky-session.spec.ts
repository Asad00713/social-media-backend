import {
  BLUESKY_REFRESH_WITHIN_MS,
  blueskyAccessJwtNeedsRefresh,
} from './bluesky-session';

const NOW = Date.parse('2026-12-11T12:00:00Z');
const MIN = 60 * 1000;

/** An unsigned JWT whose payload carries `exp` (seconds). */
function jwt(payload: Record<string, unknown>): string {
  const part = (o: unknown) =>
    Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${part({ alg: 'ES256K', typ: 'at+jwt' })}.${part(payload)}.c2ln`;
}
const expIn = (ms: number) => jwt({ exp: Math.floor((NOW + ms) / 1000) });

describe('blueskyAccessJwtNeedsRefresh', () => {
  it('leaves a token with plenty of life alone', () => {
    expect(blueskyAccessJwtNeedsRefresh(expIn(2 * 60 * MIN), NOW)).toBe(false);
  });

  it('refreshes a token expiring inside the window', () => {
    expect(blueskyAccessJwtNeedsRefresh(expIn(10 * MIN), NOW)).toBe(true);
  });

  it('refreshes an already-expired token', () => {
    expect(blueskyAccessJwtNeedsRefresh(expIn(-5 * MIN), NOW)).toBe(true);
  });

  it('pins the window edge', () => {
    expect(
      blueskyAccessJwtNeedsRefresh(expIn(BLUESKY_REFRESH_WITHIN_MS + MIN), NOW),
    ).toBe(false);
    expect(
      blueskyAccessJwtNeedsRefresh(expIn(BLUESKY_REFRESH_WITHIN_MS - MIN), NOW),
    ).toBe(true);
  });

  it('refreshes when the token cannot be read', () => {
    // Guessing "still fine" is what let the old token die; a needless
    // refresh costs one call.
    for (const bad of [
      'access',
      'a.b',
      'a.!!!.c',
      jwt({ sub: 'did:plc:x' }),
      jwt({ exp: 'soon' }),
      '',
    ]) {
      expect(blueskyAccessJwtNeedsRefresh(bad, NOW)).toBe(true);
    }
  });
});
