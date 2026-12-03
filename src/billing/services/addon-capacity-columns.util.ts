/**
 * Which `workspace_usage` column records each add-on's PURCHASED capacity.
 *
 * SHARED ON PURPOSE, by the grant and the revoke. `workspace_usage` splits
 * capacity in two: `channelsLimit`/`membersLimit`/`aiTokensLimit` hold the
 * PLAN's base allowance — `resolveWorkspaceLimits` returns those and
 * "deliberately EXCLUDE[s] purchased add-ons" — while these three columns hold
 * what was bought, because every reader computes the ceiling as
 * `limit + extraPurchased` (`usage.service.ts:131` for seats,
 * `ai-token.service.ts:248` for the live AI quota, and six more).
 *
 * So whoever grants capacity and whoever takes it back must agree on which
 * column belongs to which add-on. They did not: the grant wrote the column and
 * `revokeAddon` deleted only the `subscription_items` row, leaving the paid-for
 * seats and AI credits granted for free, indefinitely. Two copies of this map
 * would have let the same disagreement return the next time an add-on type is
 * added, so there is one.
 *
 * EXTRA_WORKSPACE is absent deliberately, not forgotten. It raises
 * `maxWorkspaces`, which `getWorkspaceLimits` computes LIVE from plan + items
 * and never materializes into a usage row — `addon.service`'s own
 * `updateUsageLimitsForAddon` returns early for it for the same reason. Giving
 * it a column would also open the arbitrage `limit-resolver.util.ts` closes on
 * purpose: a purchased workspace carries ZERO channels so that buying a
 * workspace is never a cheaper route to channels.
 */
export const PURCHASED_CAPACITY_COLUMN: Record<string, string> = {
  EXTRA_CHANNEL: 'extraChannelsPurchased',
  EXTRA_MEMBER: 'extraMembersPurchased',
  EXTRA_AI_TOKENS: 'extraAiTokensPurchased',
};
