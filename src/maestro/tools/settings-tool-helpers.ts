import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { ToolContext } from '../maestro.types';
import type { NavigationDestination } from './navigate.tools';

/**
 * Small helpers shared by the parity phase 5 tools (workspace, team,
 * notifications, account, billing, integrations, Maestro settings, help).
 */

/** The same class-validator rules the REST route's ValidationPipe applies. */
export async function validationErrors<T extends object>(
  cls: new () => T,
  body: object,
): Promise<string[]> {
  const instance = plainToInstance(cls, body);
  const errors = await validate(instance, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return errors.flatMap((e) => {
    const own = Object.values(e.constraints ?? {});
    const nested = (e.children ?? []).flatMap((c) =>
      Object.values(c.constraints ?? {}),
    );
    return [...own, ...nested];
  });
}

/** The DTO instance after class-transformer ran (trims, dedupes, defaults). */
export function transformed<T extends object>(
  cls: new () => T,
  body: object,
): T {
  return plainToInstance(cls, body);
}

/**
 * What an R3 action returns: Maestro never does it, it only opens the screen.
 *
 * Not a `navigate` result itself — `navigate_to` is only assembled where there
 * is a page to open, so the model is told to call it (web) or to say where the
 * screen is (bridge).
 */
export interface Handoff {
  handoff: true;
  destination: NavigationDestination;
  message: string;
}

export function handoff(
  destination: NavigationDestination,
  what: string,
): Handoff {
  return {
    handoff: true,
    destination,
    message: `${what} Maestro does not do this itself. In the web app, open the screen with navigate_to({ destination: "${destination}" }) and tell the user what to do there; on a chat bridge, tell them where to find it in the web app.`,
  };
}

/** True when the caller holds the workspace itself (or is platform support). */
export function isOwnerCtx(ctx: ToolContext): boolean {
  return ctx.role === 'OWNER' || ctx.role === 'SUPER_ADMIN';
}

export function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function money(cents: number | null | undefined, currency = 'USD') {
  if (typeof cents !== 'number') return null;
  return `${(cents / 100).toFixed(2)} ${currency.toUpperCase()}`;
}

/** An ISO instant as a plain date ("2026-12-24"), or the fallback. */
export function day(value: string | Date | null | undefined, fallback = '') {
  if (!value) return fallback;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? fallback : d.toISOString().slice(0, 10);
}
