export type WorkspaceRole = 'OWNER' | 'ADMIN' | 'MEMBER' | 'GUEST';
export type Capability =
  | 'billing:manage'
  | 'workspace:delete'
  | 'team:view'
  | 'team:manage'
  /** Refresh a channel, rename or pin it, reorder channels, manage Pinterest boards. */
  | 'channels:manage'
  /**
   * Connect, reconnect, pause, resume or disconnect a channel, delete its
   * history, restore it, purge its YouTube data, and send connect links.
   * These spend plan channel slots or stop the whole team's publishing.
   */
  | 'channels:connect'
  | 'posts:publish'
  /** See posts, the planner and insights. A Viewer (GUEST) holds it. */
  | 'posts:view'
  /** Comment on a post, and resolve or reopen a comment. A Viewer (GUEST) holds it. */
  | 'posts:comment'
  /** Approve a draft someone asked to have approved ("Needs approval"). */
  | 'posts:approve'
  /**
   * Change the workspace approval policy, and read how many drafts a switch
   * to `none` would release. The owner alone: under `everyone` an admin is
   * covered too, and must not be able to switch approvals off to wipe their
   * own sent-back request (owner decision, review I3).
   */
  | 'approvals:manage'
  | 'inbox:reply'
  /** Create and edit drafts, and use the composer. A Viewer (GUEST) does not hold it. */
  | 'posts:draft'
  | 'inbox:view'
  | 'analytics:view'
  /** Change the workspace brand kit and brand voice. */
  | 'brand:manage'
  /** Create, change, share and send Insights reports; they email people outside the workspace. */
  | 'reports:manage'
  /** Open Settings and read the workspace-level pages (Settings spec §4.2). */
  | 'settings:view'
  /** Change workspace General, publishing defaults and the invite link (Settings spec §4.2). */
  | 'workspace:manage'
  /** Create, rename, recolour, merge and delete workspace labels (Settings spec §4.2). */
  | 'labels:manage'
  /** Delete workspace contacts (one or many) and export them as CSV. Owner and Admin only. */
  | 'contacts:manage'
  /**
   * Send a WhatsApp campaign to many people, and approve or send back a
   * member's. Messages cost the business money and can't be taken back.
   */
  | 'campaigns:broadcast';

export const ROLE_RANK: Record<WorkspaceRole, number> = {
  OWNER: 4,
  ADMIN: 3,
  MEMBER: 2,
  GUEST: 1,
};

export const CAPABILITY_MIN_ROLE: Record<Capability, WorkspaceRole> = {
  'billing:manage': 'OWNER',
  'workspace:delete': 'OWNER',
  'team:view': 'GUEST',
  'team:manage': 'ADMIN',
  'channels:manage': 'MEMBER',
  'channels:connect': 'ADMIN',
  'posts:publish': 'MEMBER',
  'posts:approve': 'ADMIN',
  'approvals:manage': 'OWNER',
  'inbox:reply': 'MEMBER',
  'posts:view': 'GUEST',
  'posts:comment': 'GUEST',
  'posts:draft': 'MEMBER',
  'inbox:view': 'GUEST',
  'analytics:view': 'GUEST',
  'brand:manage': 'ADMIN',
  'reports:manage': 'MEMBER',
  'settings:view': 'MEMBER',
  'workspace:manage': 'ADMIN',
  'labels:manage': 'MEMBER',
  'contacts:manage': 'ADMIN',
  'campaigns:broadcast': 'ADMIN',
};

export function roleCan(role: WorkspaceRole, capability: Capability): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[CAPABILITY_MIN_ROLE[capability]];
}
