import { Logger } from '@nestjs/common';
import { YouTubeService } from './youtube.service';

/**
 * The weekly YouTube authorization sweep marks a channel expired, and emails
 * its owner to reconnect, the moment `checkAuthorization` says
 * `unauthorized`. Google answers several NON-auth conditions with a 403 too:
 * the project's daily quota (`quotaExceeded`) and rate limits
 * (`rateLimitExceeded`, `userRateLimitExceeded`). Those say nothing about the
 * grant, and reading them as revocation flips every healthy channel in the
 * sweep.
 */

/** Google's error domain for each reason, as its API returns them. */
const DOMAIN: Record<string, string> = {
  quotaExceeded: 'youtube.quota',
  rateLimitExceeded: 'usageLimits',
  userRateLimitExceeded: 'usageLimits',
};

function googleError(status: number, reason: string, message: string) {
  return new Response(
    JSON.stringify({
      error: {
        code: status,
        message,
        errors: [{ message, domain: DOMAIN[reason] ?? 'global', reason }],
      },
    }),
    { status },
  );
}

function make() {
  return new YouTubeService({
    tryConsume: jest.fn().mockResolvedValue({ allowed: true, remaining: 9000 }),
  } as never);
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('YouTubeService.checkAuthorization', () => {
  it.each([
    [
      'quotaExceeded',
      'The request cannot be completed because you have exceeded your quota.',
    ],
    ['rateLimitExceeded', 'Rate Limit Exceeded'],
    ['userRateLimitExceeded', 'User Rate Limit Exceeded'],
  ])(
    'a 403 %s is inconclusive, not a revoked grant',
    async (reason, message) => {
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(googleError(403, reason, message));

      const check = await make().checkAuthorization('tok');

      expect(check).toMatchObject({ authorized: false, reason: 'error' });
    },
  );

  it('a 401 is still a revoked grant', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(googleError(401, 'authError', 'Invalid Credentials'));

    const check = await make().checkAuthorization('tok');

    expect(check).toMatchObject({ authorized: false, reason: 'unauthorized' });
  });

  it('a 403 for missing permission is still a revoked grant', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        googleError(
          403,
          'insufficientPermissions',
          'Request had insufficient authentication scopes.',
        ),
      );

    const check = await make().checkAuthorization('tok');

    expect(check).toMatchObject({ authorized: false, reason: 'unauthorized' });
  });
});
