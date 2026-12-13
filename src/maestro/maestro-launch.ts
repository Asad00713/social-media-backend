import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { parseAllowlist } from '../auth/allowlist';

/**
 * The one switch that decides whether Maestro (the agent) may run.
 *
 * Maestro ships as "Coming soon". The frontend hides it, but that is not a
 * gate: the bridge reaches this backend straight from Telegram/WhatsApp, and
 * any API route can be called directly. So the backend keeps its own switch,
 * and every Maestro entry point asks THIS class -- never the env itself -- so
 * there is one spelling of "is Maestro on" to audit.
 *
 * ON only when `MAESTRO_ENABLED` is exactly `'true'`. Absent, empty, `'1'`,
 * `'TRUE'`, `'yes'` -- all OFF. Failing closed is the point: a typo in the
 * deploy config must not quietly launch an agent that spends tokens and
 * publishes on people's behalf.
 *
 * Testers: `MAESTRO_TESTER_EMAILS` (comma-separated, case-insensitive,
 * trimmed -- parsed like `ALLOWLIST_EMAILS`) opens Maestro for just those
 * accounts while it stays OFF for everyone else, so it can be tried on prod.
 * Empty/unset = nobody extra (fail closed). There is deliberately NO super-admin
 * bypass: the list is the only door besides the global switch.
 *
 * Read on every call rather than cached at boot, so a test (or an operator
 * restarting with a new value) never sees a stale answer.
 */

export const MAESTRO_COMING_SOON_CODE = 'MAESTRO_COMING_SOON';
export const MAESTRO_COMING_SOON_MESSAGE = 'Maestro is coming soon.';

/** The single fixed reply the bridge sends while Maestro is OFF. */
export const MAESTRO_BRIDGE_COMING_SOON_TEXT =
  "Maestro is coming soon. We'll let you know when it's ready.";

/** True when `email` is on the tester list. Empty list / no email = false. */
export function isMaestroTester(
  email: string | null | undefined,
  testersRaw: string | undefined,
): boolean {
  if (!email) return false;
  const list = parseAllowlist(testersRaw);
  if (list.length === 0) return false;
  return list.includes(email.trim().toLowerCase());
}

/**
 * THE rule: Maestro is open for this person when it is on for everyone, or
 * when they are a listed tester. Pure, so code outside MaestroModule (the
 * `/auth/me` payload in AuthModule) shares it without importing the module.
 */
export function isMaestroOpenFor(
  email: string | null | undefined,
  enabledRaw: string | undefined,
  testersRaw: string | undefined,
): boolean {
  return enabledRaw === 'true' || isMaestroTester(email, testersRaw);
}

/**
 * The same rule fed from `process.env`, for callers without ConfigService
 * (AuthService). ConfigModule loads `.env` into `process.env`, so both readers
 * see the same values.
 */
export function isMaestroOpenForEnv(email: string | null | undefined): boolean {
  return isMaestroOpenFor(
    email,
    process.env.MAESTRO_ENABLED,
    process.env.MAESTRO_TESTER_EMAILS,
  );
}

@Injectable()
export class MaestroLaunch {
  constructor(private readonly config: ConfigService) {}

  /** On for EVERYONE (`MAESTRO_ENABLED === 'true'`). */
  isEnabled(): boolean {
    return this.config.get<string>('MAESTRO_ENABLED') === 'true';
  }

  /** Whether any tester is listed -- lets the bridge skip its DB read when not. */
  hasTesters(): boolean {
    return (
      parseAllowlist(this.config.get<string>('MAESTRO_TESTER_EMAILS')).length >
      0
    );
  }

  /** On for this person: globally, or because they are a listed tester. */
  isEnabledFor(email: string | null | undefined): boolean {
    return isMaestroOpenFor(
      email,
      this.config.get<string>('MAESTRO_ENABLED'),
      this.config.get<string>('MAESTRO_TESTER_EMAILS'),
    );
  }
}

/** The 403 every gated Maestro route answers with while Maestro is OFF (for this caller). */
export function maestroComingSoon(): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    code: MAESTRO_COMING_SOON_CODE,
    message: MAESTRO_COMING_SOON_MESSAGE,
  });
}

/**
 * Applied to the WHOLE `MaestroController`, so every `/maestro/*` route --
 * including ones added later -- is closed while Maestro is OFF. Class-level
 * rather than per-route on purpose: a per-route list is the one somebody
 * forgets to extend.
 *
 * Runs after `JwtAuthGuard`, so `req.user.email` is the caller's current email
 * (read fresh from the DB by the JWT strategy) -- a listed tester passes.
 */
@Injectable()
export class MaestroLaunchGuard implements CanActivate {
  constructor(private readonly launch: MaestroLaunch) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context
      .switchToHttp()
      .getRequest<{ user?: { email?: string | null } }>();
    if (!this.launch.isEnabledFor(req?.user?.email)) throw maestroComingSoon();
    return true;
  }
}
