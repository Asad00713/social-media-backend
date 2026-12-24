import type { AgentToolDefinition } from '../maestro.types';
import { assembleMaestroTools, type MaestroToolDeps } from './assemble';
import { policyFor, type ToolPolicy } from './tool-policy';

/**
 * Owner decision 2026-12-24 (R3): Maestro never pays, never changes sign-in
 * security, never deletes the account or a workspace, never transfers
 * ownership, never sets a key, never links a bridge and never changes its
 * own "ask before acting" switch. R3 is never a tool, so neither a model
 * nor an injected instruction can reach it.
 *
 * Asserted over the WHOLE assembled tool set, so a later tool that slips one
 * in fails here, not in review.
 */

function allTools(): AgentToolDefinition[] {
  const s = {} as never;
  const deps = new Proxy({} as MaestroToolDeps, {
    // Every dep is a stub: the factories only close over them.
    get: (_t, key) =>
      key === 'library'
        ? { items: s, templates: s, snippets: s, links: s, categories: s }
        : s,
  });
  return assembleMaestroTools(deps, {
    webSearchEnabled: true,
    canNavigate: true,
    slackEnabled: true,
  });
}

/** Phase 5 tools, by name. */
const PHASE5 = [
  'workspace_manage',
  'switch_workspace',
  'team_manage',
  'my_invitations',
  'notifications',
  'account_settings',
  'billing',
  'integrations',
  'maestro_settings',
  'help',
];

const FORBIDDEN_TOOL_NAMES = [
  'change_password',
  'set_password',
  'change_email',
  'update_email',
  'enable_2fa',
  'disable_2fa',
  'two_factor',
  'sign_out_sessions',
  'revoke_sessions',
  'delete_account',
  'delete_workspace',
  'transfer_ownership',
  'checkout',
  'create_checkout',
  'upgrade_plan',
  'purchase_addon',
  'buy_addon',
  'add_payment_method',
  'payment_portal',
  'set_maestro_key',
  'set_api_key',
  'link_bridge',
  'link_telegram',
  'link_whatsapp',
  'set_confirm_before_send',
  'ask_before_acting',
];

/** The action values a tool's `action` enum accepts. */
function actionsOf(tool: AgentToolDefinition): string[] {
  const schema = tool.inputSchema.action as { options?: string[] } | undefined;
  return schema?.options ?? [];
}

describe('R3 is never a tool', () => {
  const tools = allTools();
  const names = tools.map((t) => t.name);

  it('assembles every phase 5 tool', () => {
    for (const n of PHASE5) expect(names).toContain(n);
  });

  it.each(FORBIDDEN_TOOL_NAMES)('no tool is named %s', (name) => {
    expect(names).not.toContain(name);
  });

  it('no tool takes a password, a key, a card number or a confirm-toggle as input', () => {
    const offending = tools.flatMap((t) =>
      Object.keys(t.inputSchema)
        .filter((k) =>
          /password|apikey|api_key|secret|cardnumber|cvc|confirmBeforeSend|twoFactor|otp|backupCode/i.test(
            k,
          ),
        )
        .map((k) => `${t.name}.${k}`),
    );
    expect(offending).toEqual([]);
  });
});

describe('phase 5 policies', () => {
  const tools = allTools().filter((t) => PHASE5.includes(t.name));

  /** Every action of every phase 5 tool with its resolved policy. */
  const rows: [string, string, ToolPolicy][] = tools.flatMap((t) => {
    const actions = actionsOf(t);
    return actions.length
      ? actions.map((a): [string, string, ToolPolicy] => [
          t.name,
          a,
          policyFor(t.policy!, { action: a }),
        ])
      : [
          [t.name, '-', policyFor(t.policy!, {})] as [
            string,
            string,
            ToolPolicy,
          ],
        ];
  });

  it('every phase 5 tool declares an inline policy', () => {
    for (const t of tools)
      expect([t.name, typeof t.policy]).not.toEqual([t.name, 'undefined']);
  });

  it('every R2 action has a server-built card and is not released by a typed yes on a bridge', () => {
    const bad = rows
      .filter(([, , p]) => p.risk === 'R2')
      .filter(
        ([, , p]) =>
          typeof (p.confirmAsync ?? p.confirm) !== 'function' ||
          p.bridge !== 'web-only',
      )
      .map(([t, a]) => `${t}.${a}`);
    expect(bad).toEqual([]);
  });

  it.each([
    ['team_manage', 'invite'],
    ['team_manage', 'change_role'],
    ['team_manage', 'remove_member'],
    ['billing', 'change_plan'],
    ['billing', 'cancel'],
    ['billing', 'resume'],
    ['billing', 'remove_addon'],
    ['billing', 'update_billing_details'],
    ['integrations', 'disconnect'],
    ['workspace_manage', 'set_approval_policy'],
    ['maestro_settings', 'remove_key'],
    ['maestro_settings', 'disconnect_whatsapp_agent'],
  ])('%s.%s always confirms, whatever the user’s setting', (tool, action) => {
    const row = rows.find(([t, a]) => t === tool && a === action);
    expect(row?.[2]).toMatchObject({ risk: 'R2', alwaysConfirm: true });
  });

  it.each([
    ['workspace_manage', 'delete'],
    ['workspace_manage', 'transfer_ownership'],
    ['account_settings', 'change_email'],
    ['account_settings', 'change_password'],
    ['account_settings', 'two_factor'],
    ['account_settings', 'sign_out_sessions'],
    ['account_settings', 'delete_account'],
    ['billing', 'upgrade'],
    ['billing', 'buy_addon'],
    ['billing', 'payment_method'],
    ['billing', 'portal'],
    ['maestro_settings', 'set_key'],
    ['maestro_settings', 'link_bridge'],
    ['maestro_settings', 'ask_before_acting'],
    ['integrations', 'connect'],
    ['team_manage', 'copy_invite_link'],
  ])('%s.%s is a handoff: R0, no card, no write', (tool, action) => {
    const row = rows.find(([t, a]) => t === tool && a === action);
    expect(row?.[2].risk).toBe('R0');
  });

  it('every capability a phase 5 write needs is a real one a guest lacks', () => {
    const weakWrites = rows
      .filter(([, , p]) => p.risk !== 'R0')
      .filter(([, , p]) => p.access === 'read')
      .map(([t, a]) => `${t}.${a}`);
    expect(weakWrites).toEqual([]);
  });
});
