import type { Workspace } from '../drizzle/schema';

export type WorkspaceRoleLabel = 'OWNER' | 'ADMIN' | 'MEMBER' | 'GUEST';

// Workspace shape safe to return to clients: excludes admin-only internal
// columns (`suspensionNote`, `suspendedById`) and the Maestro BYOK credential
// (`maestroAnthropicKey`, encrypted but still a secret — it must NEVER leave
// the server; settings read it via GET /maestro/key, which returns only a
// masked hint). Keep in sync with the `columns` projection used in
// AuthService#whoAmI.
export type PublicWorkspace = Omit<
  Workspace,
  | 'suspensionNote'
  | 'suspendedById'
  | 'maestroAnthropicKey'
  | 'maestroAnthropicKeyHint'
  | 'maestroAnthropicKeySetAt'
  | 'maestroOnboardedAt'
  // Served by GET /home/workspaces/:id/summary; kept out of /auth/me.
  | 'weeklyPostGoal'
  // Workspace settings (0093), served by the workspace settings endpoints.
  // inviteLinkCode is a join secret and never belongs in /auth/me.
  // approvalPolicy is NOT left out: the app shell reads it on every page to
  // show or hide the approval surfaces (policy `none` = no approvals at all),
  // so it rides on the same reads instead of a settings fetch per workspace.
  | 'shortenLinksDefault'
  | 'utmDefault'
  | 'inviteLinkCode'
  | 'inviteLinkEnabled'
  // Soft-delete bookkeeping (migration 0088). Every read behind /auth/me
  // filters deleted workspaces out, so these would always be null here —
  // and who deleted a workspace is not the client's business.
  | 'deletedAt'
  | 'deletedById'
>;

export type WorkspaceWithRole = PublicWorkspace & { role: WorkspaceRoleLabel };

export function mergeWorkspacesWithRoles(
  owned: PublicWorkspace[],
  memberships: {
    workspace: PublicWorkspace;
    role: 'ADMIN' | 'MEMBER' | 'GUEST';
  }[],
): WorkspaceWithRole[] {
  const byId = new Map<string, WorkspaceWithRole>();
  for (const w of owned) byId.set(w.id, { ...w, role: 'OWNER' });
  for (const m of memberships) {
    if (byId.has(m.workspace.id)) continue; // owner wins
    byId.set(m.workspace.id, { ...m.workspace, role: m.role });
  }
  return [...byId.values()];
}
