import { join } from 'node:path';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { findTransactionControl, readMigrations } from './runner';
import { users } from '../schema/users.schema';

/**
 * 0108 adds users.bonus_channels: extra channel slots an operator grants a
 * FREE account without changing its plan. Read as text, like the other
 * migration specs here: what can go wrong without a database is the file
 * itself - a missing IF NOT EXISTS, a nullable or default-less column the
 * code reads as a number, a stray transaction keyword that stops the boot.
 */
const NAME = '0108_users_bonus_channels.sql';

function statementsOf(sql: string): string[] {
  return sql
    .replace(/--.*$/gm, '')
    .replace(/DO \$\$[\s\S]*?END \$\$;/g, 'DO_BLOCK;')
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

describe('0108 users bonus channels', () => {
  const files = readMigrations(join(process.cwd(), 'drizzle', 'migrations'));
  const file = files.find((f) => f.name === NAME);
  const sql = file?.sql ?? '';
  const code = sql.replace(/--.*$/gm, '');

  it('is a migration the boot runner accepts, and the only 0108', () => {
    expect(file).toBeDefined();
    expect(findTransactionControl(sql)).toEqual([]);
    expect(files.filter((f) => f.name.startsWith('0108_'))).toHaveLength(1);
  });

  it('bounds its lock wait first', () => {
    expect(statementsOf(sql)[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('adds bonus_channels idempotently as integer NOT NULL DEFAULT 0', () => {
    expect(code).toMatch(
      /ALTER TABLE "users"\s+ADD COLUMN IF NOT EXISTS "bonus_channels" integer DEFAULT 0 NOT NULL;/,
    );
  });

  it('guards the non-negative CHECK by a pg_constraint lookup, NOT VALID', () => {
    expect(code).toMatch(
      /IF NOT EXISTS \(\s*SELECT 1 FROM pg_constraint\s+WHERE conname = 'users_bonus_channels_non_negative'/,
    );
    expect(code).toMatch(
      /ADD CONSTRAINT "users_bonus_channels_non_negative"\s+CHECK \("bonus_channels" >= 0\)\s+NOT VALID;/,
    );
  });

  it('only touches users: no other table, no data change, nothing dropped', () => {
    expect(code).not.toMatch(/\b(UPDATE|INSERT|DELETE|DROP|TRUNCATE)\b/i);
    expect(code).not.toMatch(/CREATE TABLE/i);
    const altered = [...code.matchAll(/ALTER TABLE "?(\w+)"?/g)].map(
      (m) => m[1],
    );
    expect(new Set(altered)).toEqual(new Set(['users']));
  });

  it('matches the Drizzle schema', () => {
    const col = getTableConfig(users).columns.find(
      (c) => c.name === 'bonus_channels',
    );
    expect(col).toBeDefined();
    expect(col!.getSQLType()).toBe('integer');
    expect(col!.notNull).toBe(true);
    expect(col!.default).toBe(0);
  });
});
