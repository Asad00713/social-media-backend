import { join } from 'node:path';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { findTransactionControl, readMigrations } from './runner';
import {
  marketingContacts,
  marketingSyncRuns,
} from '../schema/marketing.schema';
import { users } from '../schema/users.schema';

/**
 * 0106 adds the marketing opt-out columns to users and the two Sender sync
 * tables. Read as text, like the other migration specs here; the DB spec
 * (src/marketing/sync/marketing-contacts.repository.db.spec.ts) applies it
 * twice against a local database.
 */
const NAME = '0106_marketing_sender_sync.sql';

function statementsOf(sql: string): string[] {
  return sql
    .replace(/--.*$/gm, '')
    .replace(/DO \$\$[\s\S]*?END \$\$;/g, 'DO_BLOCK;')
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

describe('0106 marketing sender sync', () => {
  const files = readMigrations(join(process.cwd(), 'drizzle', 'migrations'));
  const file = files.find((f) => f.name === NAME);
  const sql = file?.sql ?? '';
  const code = sql.replace(/--.*$/gm, '');

  it('is a migration the boot runner accepts, and the only 0106', () => {
    expect(file).toBeDefined();
    expect(findTransactionControl(sql)).toEqual([]);
    expect(files.filter((f) => f.name.startsWith('0106_'))).toHaveLength(1);
  });

  it('bounds its lock wait first', () => {
    expect(statementsOf(sql)[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('is idempotent: every create and add says IF NOT EXISTS', () => {
    for (const s of statementsOf(sql)) {
      if (/^(CREATE|ALTER TABLE)/.test(s)) {
        expect(s).toMatch(/IF NOT EXISTS/);
      }
    }
    // The CHECK on users is guarded by a pg_constraint lookup.
    expect(code).toMatch(
      /IF NOT EXISTS \(\s*SELECT 1 FROM pg_constraint\s+WHERE conname = 'users_marketing_opt_out_source_check'/,
    );
  });

  it('adds no foreign key: contacts must outlive a hard delete', () => {
    expect(code).not.toMatch(/REFERENCES/i);
  });

  it('adds the users CHECK NOT VALID, so it scans nothing', () => {
    expect(code).toMatch(
      /ADD CONSTRAINT "users_marketing_opt_out_source_check"[\s\S]*NOT VALID;/,
    );
  });

  it('creates every column the Drizzle schema declares', () => {
    for (const table of [marketingContacts, marketingSyncRuns]) {
      const cfg = getTableConfig(table);
      const body = code.slice(
        code.indexOf(`CREATE TABLE IF NOT EXISTS "${cfg.name}"`),
      );
      for (const col of cfg.columns) {
        expect(body).toContain(`"${col.name}"`);
      }
    }
    const userCols = getTableConfig(users).columns.map((c) => c.name);
    expect(userCols).toEqual(
      expect.arrayContaining([
        'marketing_opt_out_at',
        'marketing_opt_out_source',
      ]),
    );
    expect(code).toContain(
      'ADD COLUMN IF NOT EXISTS "marketing_opt_out_at" timestamp with time zone',
    );
    expect(code).toContain(
      'ADD COLUMN IF NOT EXISTS "marketing_opt_out_source" varchar(16)',
    );
  });
});
