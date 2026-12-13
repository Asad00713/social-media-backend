import { join } from 'node:path';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { findTransactionControl, readMigrations } from './runner';
import { maestroWhatsAppAgents } from '../schema/maestro-whatsapp-agents.schema';
import { maestroChannelLinks } from '../schema/maestro-links.schema';
import { maestroBridgeThreads } from '../schema/maestro-bridge-threads.schema';
import { NOTIFICATION_TYPES } from '../schema/notifications.schema';

/**
 * 0107 adds the WhatsApp agent table (and heals the two push-only Maestro
 * bridge tables it depends on). Read as text here; the DB spec
 * (maestro-whatsapp-agents.db.spec.ts) applies it twice on a local database.
 */
const NAME = '0107_maestro_whatsapp_agents.sql';

function statementsOf(sql: string): string[] {
  return sql
    .replace(/--.*$/gm, '')
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

describe('0107 maestro whatsapp agents', () => {
  const files = readMigrations(join(process.cwd(), 'drizzle', 'migrations'));
  const file = files.find((f) => f.name === NAME);
  const sql = file?.sql ?? '';
  const code = sql.replace(/--.*$/gm, '');

  it('is a migration the boot runner accepts, and the only 0107', () => {
    expect(file).toBeDefined();
    expect(findTransactionControl(sql)).toEqual([]);
    expect(files.filter((f) => f.name.startsWith('0107_'))).toHaveLength(1);
  });

  it('bounds its lock wait first', () => {
    expect(statementsOf(sql)[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('is idempotent: every create and add says IF NOT EXISTS', () => {
    for (const s of statementsOf(sql).slice(1)) {
      expect(s).toMatch(/IF NOT EXISTS/);
    }
  });

  it('is additive only: drops, deletes and updates nothing', () => {
    const stmts = code.replace(/ON DELETE CASCADE/g, '');
    expect(stmts).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE|RENAME)\b/i);
  });

  it('leaves the old Cloud API WhatsApp links alone (owner: keep that bridge)', () => {
    expect(code).not.toMatch(/revoked/i);
  });

  it('creates every column the three Drizzle schemas declare', () => {
    for (const table of [
      maestroChannelLinks,
      maestroBridgeThreads,
      maestroWhatsAppAgents,
    ]) {
      const cfg = getTableConfig(table);
      const start = code.indexOf(`CREATE TABLE IF NOT EXISTS "${cfg.name}"`);
      expect(start).toBeGreaterThan(-1);
      const body = code.slice(start, code.indexOf(');', start));
      for (const col of cfg.columns) {
        expect(body).toContain(`"${col.name}"`);
      }
    }
  });

  it('declares every index and CHECK of the agent schema', () => {
    const cfg = getTableConfig(maestroWhatsAppAgents);
    for (const idx of cfg.indexes) {
      expect(code).toContain(`"${idx.config.name}"`);
    }
    for (const c of cfg.checks) {
      expect(code).toContain(`"${c.name}"`);
    }
  });

  it('adds the bell type the schema lists', () => {
    expect(NOTIFICATION_TYPES).toContain('maestro_bridge_disconnected');
    expect(code).toContain(
      `ALTER TYPE "public"."notification_type" ADD VALUE IF NOT EXISTS 'maestro_bridge_disconnected'`,
    );
  });
});
