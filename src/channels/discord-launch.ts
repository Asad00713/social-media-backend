import { parseAllowlist } from '../auth/allowlist';

/**
 * Whether Discord connections are open for a person, while Discord is still
 * "Coming soon" in the frontend's launch map.
 *
 * The frontend reads the answer from `/auth/me` as `discordEnabled` and opens
 * the Discord connect for that account alone, so Discord can be tried on prod
 * before everyone gets it. The tester list itself is never sent.
 *
 * - `DISCORD_ENABLED` exactly `'true'`: open for everyone. Any other value,
 *   including `'TRUE'`, `'1'` and unset, means off.
 * - `DISCORD_TESTER_EMAILS`: comma-separated emails, parsed like
 *   `ALLOWLIST_EMAILS` (trimmed, case-insensitive). Empty or unset means no
 *   tester.
 *
 * This only decides what the frontend shows. The Discord routes are not gated:
 * the integration is finished, so a Discord channel connected some other way
 * works like any other.
 *
 * A pure function read from `process.env` on every call, so AuthModule does
 * not import the channels module and a restart with a new value is never
 * stale.
 */
export function isDiscordOpenFor(
  email: string | null | undefined,
  enabledRaw: string | undefined,
  testersRaw: string | undefined,
): boolean {
  if (enabledRaw === 'true') return true;
  if (!email) return false;
  return parseAllowlist(testersRaw).includes(email.trim().toLowerCase());
}

/** The same rule fed from `process.env`, for `/auth/me`. */
export function isDiscordOpenForEnv(email: string | null | undefined): boolean {
  return isDiscordOpenFor(
    email,
    process.env.DISCORD_ENABLED,
    process.env.DISCORD_TESTER_EMAILS,
  );
}
