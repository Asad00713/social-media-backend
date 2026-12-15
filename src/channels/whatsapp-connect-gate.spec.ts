import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Source-level audit, like `src/billing/plan/gated-controllers.spec.ts`:
 * booting `ChannelsController` would need the whole channels graph, and what
 * can silently break here is the wiring -- a guard missing, or listed BEFORE
 * `JwtAuthGuard` so `req.user` is still empty when it runs.
 */
const src = readFileSync(join(__dirname, 'channels.controller.ts'), 'utf8');

function guardsOf(route: string): string {
  const at = src.indexOf(`@Post('${route}')`);
  expect(at).toBeGreaterThan(-1);
  return /@UseGuards\(([^)]*)\)/.exec(src.slice(at, at + 400))?.[1] ?? '';
}

describe('WhatsApp connect gate', () => {
  it.each([
    'workspaces/:workspaceId/whatsapp/connect',
    'workspaces/:workspaceId/whatsapp/embedded-signup',
  ])('%s is behind WhatsAppLaunchGuard, after JwtAuthGuard', (route) => {
    const g = guardsOf(route);
    expect(g).toContain('WhatsAppLaunchGuard');
    expect(g).toContain('JwtAuthGuard');
    expect(g.indexOf('JwtAuthGuard')).toBeLessThan(
      g.indexOf('WhatsAppLaunchGuard'),
    );
  });

  it('embedded-signup-config stays open', () => {
    const from = src.indexOf("@Get('whatsapp/embedded-signup-config')");
    expect(from).toBeGreaterThan(-1);
    const to = src.indexOf('getWhatsAppEmbeddedSignupConfig');
    expect(to).toBeGreaterThan(from);
    expect(src.slice(from, to)).not.toContain('WhatsAppLaunchGuard');
  });

  it('no webhook route is gated', () => {
    expect(
      readFileSync(join(__dirname, 'webhooks.controller.ts'), 'utf8'),
    ).not.toContain('WhatsAppLaunchGuard');
  });

  it('the guard is listed only on the two connect routes', () => {
    expect(src.match(/WhatsAppLaunchGuard/g)).toHaveLength(3); // import + 2
  });
});
