import { BadRequestException } from '@nestjs/common';

/**
 * A failed OAuth refresh, saying whether the platform actually refused the
 * grant.
 *
 * `definitive` is true when the platform answered and said no (a 4xx such as
 * `invalid_grant`, or a 200 with no token): the refresh token is dead and only
 * a reconnect helps, so the channel is marked expired.
 *
 * It is false when the platform did not decide: a network failure, a 5xx, a
 * 429 or a 408. The refresh token still works and the next attempt will most
 * likely succeed, so marking the channel expired would be wrong twice over:
 * it asks the user to reconnect a healthy channel, and `TokenRefreshScheduler`
 * only refreshes `connected` rows, so the flip would stop the refreshes that
 * keep it healthy.
 *
 * A BadRequestException, as the refresh error always was, so HTTP callers
 * still answer 400.
 */
export class TokenRefreshError extends BadRequestException {
  readonly definitive: boolean;
  /** The token endpoint's HTTP status; absent when it was never reached. */
  readonly platformStatus?: number;

  constructor(
    message: string,
    opts: { definitive: boolean; platformStatus?: number },
  ) {
    super(message);
    this.name = 'TokenRefreshError';
    this.definitive = opts.definitive;
    this.platformStatus = opts.platformStatus;
  }
}

/** Did the platform refuse the grant, given the token endpoint's status? */
export function isDefinitiveRefreshStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** True only for a refresh failure the platform did not decide. */
export function isTransientRefreshFailure(err: unknown): boolean {
  return err instanceof TokenRefreshError && !err.definitive;
}
