import { PgDialect } from 'drizzle-orm/pg-core';
import { channelTargetsSql, pendingApprovalSql } from './channel-targets.sql';

/**
 * The channel page's "Approval" tab (and its count) reads `pending`. Under
 * policy `none` approvals do not exist, so a draft still carrying a request
 * is a plain draft there: the tab is empty and the draft sits in Drafts.
 *
 * Asserted on the rendered SQL: the DB twins (channel-posts.db.spec.ts,
 * channel-page.db.spec.ts) run only with PLANNER_DB_TESTS=1.
 */
const WS = '11111111-1111-4111-8111-111111111111';
const render = (q: ReturnType<typeof pendingApprovalSql>) =>
  new PgDialect().sqlToQuery(q);

describe('pendingApprovalSql', () => {
  it("is false under the workspace's policy none, whatever the row carries", () => {
    const { sql, params } = render(pendingApprovalSql(WS));
    expect(sql).toMatch(
      /NOT EXISTS \(\s*SELECT 1 FROM workspace w\s+WHERE w\.id = \$1::uuid AND w\.approval_policy = 'none'\s*\)/,
    );
    expect(params).toEqual([WS]);
  });

  it('still reads an unanswered request the way readApproval does', () => {
    const { sql } = render(pendingApprovalSql(WS));
    expect(sql).toContain(`p.metadata->'approval'->>'required' = 'true'`);
    expect(sql).toContain(
      `jsonb_typeof(p.metadata->'approval'->'requestedById') = 'string'`,
    );
    expect(sql).toContain(
      `NULLIF(p.metadata->'approval'->>'approvedById', '') IS NULL`,
    );
  });
});

describe('channelTargetsSql', () => {
  it("asks the channel's own workspace for its policy", () => {
    const { sql, params } = new PgDialect().sqlToQuery(
      channelTargetsSql(WS, 7),
    );
    expect(sql).toContain('w.approval_policy = ');
    // Every workspace parameter is this workspace.
    const ids = params.filter((p) => typeof p === 'string' && p === WS);
    expect(ids.length).toBeGreaterThanOrEqual(2);
  });
});
