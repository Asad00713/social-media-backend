import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { parseAllowlist } from '../auth/allowlist';

/**
 * The one switch that decides whether WhatsApp (templates, and every other
 * WhatsApp surface that adopts this guard) is open.
 *
 * WhatsApp ships as "Coming soon", exactly like Maestro (`maestro-launch.ts`,
 * which this mirrors). The frontend hides it, but that is not a gate: any API
 * route can be called directly. So the backend keeps its own switch, and every
 * gated entry point asks THIS file -- never the env itself -- so there is one
 * spelling of "is WhatsApp on" to audit.
 *
 * ON for everyone only when `WHATSAPP_ENABLED` is exactly `'true'`. Absent,
 * empty, `'1'`, `'TRUE'`, `'yes'` -- all OFF. Failing closed is the point: a
 * typo in the deploy config must not quietly open a channel that sends to
 * customers' contacts.
 *
 * Testers: `WHATSAPP_TESTER_EMAILS` (comma-separated, case-insensitive,
 * trimmed -- parsed like `ALLOWLIST_EMAILS`) opens WhatsApp for just those
 * accounts while it stays OFF for everyone else, so it can be tried on prod.
 * Empty/unset = nobody extra (fail closed). There is deliberately NO
 * super-admin bypass: the list is the only door besides the global switch.
 *
 * Web service only: no worker code path reads these variables. Read on every
 * call rather than cached at boot, so a test never sees a stale answer.
 */

export const WHATSAPP_COMING_SOON_CODE = 'WHATSAPP_COMING_SOON';
export const WHATSAPP_COMING_SOON_MESSAGE = 'WhatsApp is coming soon.';

/** True when `email` is on the tester list. Empty list / no email = false. */
export function isWhatsAppTester(
  email: string | null | undefined,
  testersRaw: string | undefined,
): boolean {
  if (!email) return false;
  const list = parseAllowlist(testersRaw);
  if (list.length === 0) return false;
  return list.includes(email.trim().toLowerCase());
}

/**
 * THE rule: WhatsApp is open for this person when it is on for everyone, or
 * when they are a listed tester. Pure, so code outside ChannelsModule (e.g. the
 * `/auth/me` payload) can share it without importing the module.
 */
export function isWhatsAppOpenFor(
  email: string | null | undefined,
  enabledRaw: string | undefined,
  testersRaw: string | undefined,
): boolean {
  return enabledRaw === 'true' || isWhatsAppTester(email, testersRaw);
}

/** The same rule fed from `process.env`, for callers without ConfigService. */
export function isWhatsAppOpenForEnv(
  email: string | null | undefined,
): boolean {
  return isWhatsAppOpenFor(
    email,
    process.env.WHATSAPP_ENABLED,
    process.env.WHATSAPP_TESTER_EMAILS,
  );
}

@Injectable()
export class WhatsAppLaunch {
  constructor(private readonly config: ConfigService) {}

  /** On for EVERYONE (`WHATSAPP_ENABLED === 'true'`). */
  isEnabled(): boolean {
    return this.config.get<string>('WHATSAPP_ENABLED') === 'true';
  }

  /** On for this person: globally, or because they are a listed tester. */
  isEnabledFor(email: string | null | undefined): boolean {
    return isWhatsAppOpenFor(
      email,
      this.config.get<string>('WHATSAPP_ENABLED'),
      this.config.get<string>('WHATSAPP_TESTER_EMAILS'),
    );
  }
}

/** The 403 every gated WhatsApp route answers with while WhatsApp is OFF (for this caller). */
export function whatsAppComingSoon(): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    code: WHATSAPP_COMING_SOON_CODE,
    message: WHATSAPP_COMING_SOON_MESSAGE,
  });
}

/**
 * Closes a WhatsApp controller while WhatsApp is OFF for the caller.
 *
 * Must be listed AFTER `JwtAuthGuard` in `@UseGuards`, so `req.user.email` is
 * the caller's current email (read fresh from the DB by the JWT strategy) --
 * a listed tester passes.
 */
@Injectable()
export class WhatsAppLaunchGuard implements CanActivate {
  constructor(private readonly launch: WhatsAppLaunch) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context
      .switchToHttp()
      .getRequest<{ user?: { email?: string | null } }>();
    if (!this.launch.isEnabledFor(req?.user?.email)) throw whatsAppComingSoon();
    return true;
  }
}
