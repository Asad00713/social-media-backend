import { join } from 'node:path';
import { readMigrations } from './runner';

/**
 * I4: 0046 rewrites inbox_items under ACCESS EXCLUSIVE and 0052 locks
 * inbox_conversations EXCLUSIVE, both inside the boot migrator's transaction.
 * Without a lock_timeout either one queues behind any open transaction on the
 * still-running old instance, and every Inbox read queues behind it. Each must
 * bound its wait as its first executable statement; SET LOCAL is scoped to the
 * runner's per-file transaction. 0054 alters media_items, saved_links, plans
 * and workspace_usage (ACCESS EXCLUSIVE) and builds two indexes. 0055 rewrites
 * posts (two generated columns) under ACCESS EXCLUSIVE and builds three GIN
 * indexes. 0056 alters media_categories (ACCESS EXCLUSIVE) and adds a
 * foreign key to users. 0057 alters the five Library tables and validates
 * four CHECK constraints. 0058 creates post_comments with foreign keys to
 * posts, workspace and users (SHARE ROW EXCLUSIVE on each). 0059 creates
 * workspace_brand_kits with foreign keys to workspace, media_items and
 * users (SHARE ROW EXCLUSIVE on each).
 * 0060 adds foreign keys to users and workspace (SHARE ROW EXCLUSIVE on
 * both).
 * 0061 creates short_links with foreign keys to workspace, posts and
 * users (SHARE ROW EXCLUSIVE on each).
 * 0062 creates channel_audience with a foreign key to social_media_channels
 * (SHARE ROW EXCLUSIVE).
 * 0063 adds the pause columns to social_media_channels (ACCESS EXCLUSIVE)
 * and creates network_requests with foreign keys to workspace and users.
 * 0064 adds nickname and show_in_sidebar to social_media_channels (ACCESS
 * EXCLUSIVE).
 * 0065 updates integration rows of social_media_channels (ROW EXCLUSIVE).
 * 0066 creates insight_reports with foreign keys to workspace, media_items and
 * users (SHARE ROW EXCLUSIVE on each).
 * 0067 creates channel_connect_links with foreign keys to workspace and users
 * (SHARE ROW EXCLUSIVE on each) and adds three columns plus a foreign key to
 * social_media_channels (ACCESS EXCLUSIVE).
 * 0080 adds removed_at / removed_by to workspace_invitations (ACCESS
 * EXCLUSIVE) and a foreign key to users (SHARE ROW EXCLUSIVE).
 * 0082 adds request_id to error_logs (ACCESS EXCLUSIVE, catalog-only).
 * 0083 creates platform_incidents with a foreign key to users (SHARE ROW
 * EXCLUSIVE). 0086 builds an index on posts (SHARE) and 0087 one on
 * error_logs (SHARE), each with a tighter bound of its own, checked below.
 * 0092 adds four columns to users (ACCESS EXCLUSIVE, catalog-only).
 * 0093 adds five columns to workspace and one to workspace_invitations
 * (ACCESS EXCLUSIVE, catalog-only), then a unique index on workspace (SHARE).
 * 0094 creates workspace_labels and post_labels, backfills them, and only
 * then adds their foreign keys to workspace, users, posts and
 * workspace_labels NOT VALID (SHARE ROW EXCLUSIVE on each, to the commit).
 * 0095 drops and re-adds the foreign keys to users on six tables plus
 * workspace.owner_id NOT VALID (ACCESS EXCLUSIVE on each table and on users).
 * 0097 validates those keys (SHARE UPDATE EXCLUSIVE on each referencing
 * table, ROW SHARE on the referenced one).
 * 0098 creates user_sessions; its FK takes SHARE ROW EXCLUSIVE on users.
 * 0099 ALTERs users and known_devices: ACCESS EXCLUSIVE, metadata-only ADD
 * COLUMN; the FKs of its two new tables take SHARE ROW EXCLUSIVE on users.
 * 0100 ALTERs users (ACCESS EXCLUSIVE, catalog-only ADD COLUMN).
 * 0101 creates workspace_brand_voice; its FK takes SHARE ROW EXCLUSIVE on
 * workspace; the backfill only reads workspace_brand_profiles.
 * 0105 updates up to five rows of plans (ROW EXCLUSIVE).
 * 0106 ALTERs users (ACCESS EXCLUSIVE, catalog-only ADD COLUMN and a NOT
 * VALID CHECK) and creates two tables without foreign keys.
 * 0111 swaps the status CHECK of inbox_conversations (ACCESS EXCLUSIVE).
 * 0113 creates whatsapp_contacts; its FK takes SHARE ROW EXCLUSIVE on
 * social_media_channels.
 * 0115 adds is_group and last_attachment_kind to inbox_conversations (ACCESS
 * EXCLUSIVE, catalog-only) and backfills both under that lock.
 * 0116 takes SHARE ROW EXCLUSIVE on workspace, users and social_media_channels
 * (FKs of two new tables), plus ACCESS EXCLUSIVE on whatsapp_contact_consents
 * (catalog-only ADD COLUMNs and a CHECK).
 * 0117 creates contact_suppressions; its FK takes SHARE ROW EXCLUSIVE on
 * workspace.
 * 0118 adds the last_reaction_* columns and the generated last_activity_at
 * to inbox_conversations (ACCESS EXCLUSIVE; the STORED column rewrites the
 * table), then two list indexes on it.
 */
const FILES = [
  '0046_inbox_items_thread_key.sql',
  '0052_inbox_conversations_backfill.sql',
  '0054_library_columns.sql',
  '0055_posts_library_refs.sql',
  '0056_media_categories_created_by.sql',
  '0057_library_is_sample.sql',
  '0058_post_comments.sql',
  '0059_brand_kits.sql',
  '0060_insight_hidden_steps.sql',
  '0061_short_links.sql',
  '0062_channel_audience.sql',
  '0063_channel_pause_and_network_requests.sql',
  '0064_channel_nickname_sidebar.sql',
  '0065_release_locked_integrations.sql',
  '0066_insight_reports.sql',
  '0067_channel_connect_links.sql',
  '0080_member_soft_removal.sql',
  '0082_error_logs_request_id.sql',
  '0083_platform_status.sql',
  '0092_user_account_settings.sql',
  '0093_workspace_settings.sql',
  '0094_workspace_labels.sql',
  '0095_users_fk_set_null.sql',
  '0097_users_fk_validate.sql',
  '0098_user_sessions.sql',
  '0099_two_factor.sql',
  '0100_mfa_lock_escalation.sql',
  '0101_brand_voice.sql',
  '0105_plan_insights_history_days.sql',
  '0106_marketing_sender_sync.sql',
  '0111_inbox_open_status.sql',
  '0113_whatsapp_contacts.sql',
  '0115_inbox_conversations_is_group.sql',
  '0116_contacts.sql',
  '0117_contact_suppressions.sql',
  '0118_inbox_conversations_last_reaction.sql',
];

const firstStatement = (sql: string): string =>
  sql
    .replace(/^\s*--.*$/gm, '')
    .trim()
    .split(';')[0]
    .trim();

describe('migrations bound their lock wait (I4)', () => {
  const files = readMigrations(join(process.cwd(), 'drizzle', 'migrations'));

  it.each(FILES)('%s starts with SET LOCAL lock_timeout', (name) => {
    const file = files.find((f) => f.name === name);
    expect(file).toBeDefined();
    expect(firstStatement(file!.sql)).toBe("SET LOCAL lock_timeout = '10s'");
  });
});

describe('0086 bounds both the lock wait and the build', () => {
  const files = readMigrations(join(process.cwd(), 'drizzle', 'migrations'));
  const statements = (sql: string): string[] =>
    sql
      .replace(/^\s*--.*$/gm, '')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);

  it('sets a 3 s lock_timeout and a statement_timeout before the index', () => {
    const file = files.find(
      (f) => f.name === '0086_posts_updated_at_index.sql',
    );
    expect(file).toBeDefined();
    const [first, second, third] = statements(file!.sql);
    expect(first).toBe("SET LOCAL lock_timeout = '3s'");
    expect(second).toMatch(/^SET LOCAL statement_timeout = '\d+s'$/);
    expect(third).toMatch(/^CREATE INDEX IF NOT EXISTS "posts_updated_at_idx"/);
  });

  it('keeps the index out of 0083', () => {
    const file = files.find((f) => f.name === '0083_platform_status.sql');
    expect(file!.sql.replace(/^\s*--.*$/gm, '')).not.toMatch(/ON "posts"/);
  });
});

describe('0087 bounds both the lock wait and the build', () => {
  const files = readMigrations(join(process.cwd(), 'drizzle', 'migrations'));
  const statements = (sql: string): string[] =>
    sql
      .replace(/^\s*--.*$/gm, '')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);

  it('sets a 3 s lock_timeout and a statement_timeout before a partial index', () => {
    const file = files.find(
      (f) => f.name === '0087_error_logs_request_id_index.sql',
    );
    expect(file).toBeDefined();
    const [first, second, third, ...rest] = statements(file!.sql);
    expect(first).toBe("SET LOCAL lock_timeout = '3s'");
    expect(second).toMatch(/^SET LOCAL statement_timeout = '\d+s'$/);
    expect(third).toMatch(
      /^CREATE INDEX IF NOT EXISTS "error_logs_request_id_idx"[\s\S]*WHERE "request_id" IS NOT NULL$/,
    );
    expect(rest).toEqual([]);
  });

  it('keeps the index out of 0082, so its ACCESS EXCLUSIVE lock is short', () => {
    const file = files.find((f) => f.name === '0082_error_logs_request_id.sql');
    expect(file!.sql.replace(/^\s*--.*$/gm, '')).not.toMatch(/CREATE INDEX/i);
  });
});
