import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { parseAllowlist } from '../auth/allowlist';

/**
 * The one switch that decides whether Campaigns is open for a person.
 *
 * Campaigns ships as "Coming soon", like Maestro (`maestro-launch.ts`) and
 * WhatsApp (`whatsapp-launch.ts`). The frontend hides it, but that is not a
 * gate: any API route can be called directly, and a launched campaign
 * publishes real posts. So the backend keeps its own switch.
 *
 * - `CAMPAIGNS_ENABLED` exactly `'true'`: open for everyone. Any other value,
 *   including `'TRUE'`, `'1'` and unset, means off (fail closed).
 * - `CAMPAIGNS_TESTER_EMAILS`: comma-separated emails, parsed like
 *   `ALLOWLIST_EMAILS` (trimmed, case-insensitive). Opens Campaigns for just
 *   those accounts. Empty or unset means nobody extra. There is deliberately
 *   no super-admin bypass.
 *
 * This closes the HTTP routes only. Posts a campaign has already scheduled are
 * ordinary posts in the queue and still go out, and the evergreen jobs keep
 * running, so removing a tester does not stop a campaign they launched: pause
 * it first.
 *
 * Read from `process.env` on every call, by the web service only, so AuthModule
 * can use it for `/auth/me` without importing the campaigns module.
 */

export const CAMPAIGNS_COMING_SOON_CODE = 'CAMPAIGNS_COMING_SOON';
export const CAMPAIGNS_COMING_SOON_MESSAGE = 'Campaigns is coming soon.';

export function isCampaignsOpenFor(
  email: string | null | undefined,
  enabledRaw: string | undefined,
  testersRaw: string | undefined,
): boolean {
  if (enabledRaw === 'true') return true;
  if (!email) return false;
  return parseAllowlist(testersRaw).includes(email.trim().toLowerCase());
}

/** The same rule fed from `process.env`. */
export function isCampaignsOpenForEnv(
  email: string | null | undefined,
): boolean {
  return isCampaignsOpenFor(
    email,
    process.env.CAMPAIGNS_ENABLED,
    process.env.CAMPAIGNS_TESTER_EMAILS,
  );
}

/**
 * Closes a whole campaigns controller while Campaigns is off for the caller.
 *
 * Must be listed AFTER `JwtAuthGuard` in `@UseGuards`, so `req.user.email` is
 * the caller's current email (read fresh from the DB by the JWT strategy).
 */
@Injectable()
export class CampaignsLaunchGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context
      .switchToHttp()
      .getRequest<{ user?: { email?: string | null } }>();
    if (isCampaignsOpenForEnv(req?.user?.email)) return true;
    throw new ForbiddenException({
      statusCode: 403,
      error: 'Forbidden',
      code: CAMPAIGNS_COMING_SOON_CODE,
      message: CAMPAIGNS_COMING_SOON_MESSAGE,
    });
  }
}
