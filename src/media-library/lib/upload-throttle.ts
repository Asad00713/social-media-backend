import { UnauthorizedException } from '@nestjs/common';

/**
 * Per-person limits on the routes that store or register a file, with the
 * app's existing `ThrottlerModule` (in-memory, per process) and the
 * `@UseGuards(JwtAuthGuard, ThrottlerGuard)` + `@Throttle` pattern the
 * account-security routes use. JwtAuthGuard runs first, so `req.user` is set.
 *
 * Generous on purpose: dropping a folder of 300 pictures is 300 presigns and
 * 300 registrations, and must not be refused. The limits stop a script or a
 * stolen token from hammering storage, not a person working.
 */

/** The signed-in person's throttle key; a 401 (never a 500) without one. */
export function mediaUploadTracker(req: Record<string, unknown>): string {
  const user = req.user as { userId?: string } | undefined;
  if (!user?.userId) throw new UnauthorizedException();
  return 'media-upload:' + user.userId;
}

const TEN_MINUTES = 10 * 60 * 1000;

/** Uploads, presigns and `POST items`: 600 per 10 minutes per person, per route. */
export const MEDIA_UPLOAD_THROTTLE = {
  default: { limit: 600, ttl: TEN_MINUTES, getTracker: mediaUploadTracker },
};

/** `upload/url`, where the server downloads up to 100 MB: 120 per 10 minutes. */
export const MEDIA_LINK_THROTTLE = {
  default: { limit: 120, ttl: TEN_MINUTES, getTracker: mediaUploadTracker },
};
