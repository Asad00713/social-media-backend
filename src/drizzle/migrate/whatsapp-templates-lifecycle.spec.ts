import { join } from 'node:path';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { findTransactionControl, readMigrations } from './runner';
import {
  WHATSAPP_TEMPLATE_LOCAL_STATUS,
  whatsappMessageTemplates,
} from '../schema/whatsapp-templates.schema';
import {
  whatsappSavedPlaces,
  whatsappTemplateEvents,
  whatsappTemplateNameLocks,
  whatsappWabaStates,
} from '../schema/whatsapp-template-records.schema';
import { NOTIFICATION_TYPES } from '../schema/notifications.schema';

/**
 * 0109 / 0110 take the WhatsApp template mirror from "what Meta returned" to
 * a full lifecycle (drafts, history, name locks, per-WABA state, places). Read
 * as text, like the other migration specs here: without a database, what can
 * go wrong is the file itself - a missing IF NOT EXISTS, a DELETE that is not
 * scoped to mirror rows, the old unique index dropped before the new one is
 * built, a stray transaction keyword that stops the boot.
 */
const NAME_0109 = '0109_whatsapp_templates_lifecycle.sql';
const NAME_0110 = '0110_whatsapp_template_notification.sql';

function statementsOf(sql: string): string[] {
  return sql
    .replace(/--.*$/gm, '')
    .replace(/DO \$\$[\s\S]*?END \$\$;/g, 'DO_BLOCK;')
    .split(';')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

describe('0109 whatsapp templates lifecycle', () => {
  const files = readMigrations(join(process.cwd(), 'drizzle', 'migrations'));
  const file = files.find((f) => f.name === NAME_0109);
  const sql = file?.sql ?? '';
  const code = sql.replace(/--.*$/gm, '');

  it('is accepted by the runner and is the only 0109', () => {
    expect(file).toBeDefined();
    expect(findTransactionControl(sql)).toEqual([]);
    expect(files.filter((f) => f.name.startsWith('0109_'))).toHaveLength(1);
  });

  it('bounds its lock wait first', () => {
    expect(statementsOf(sql)[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('carries the pre-check query in its header, for the owner to run on prod', () => {
    const header = sql.split('SET LOCAL')[0];
    expect(header).toMatch(
      /SELECT workspace_id, waba_id, name, language, count\(\*\)/,
    );
    expect(header).toMatch(/HAVING count\(\*\) > 1/);
  });

  it('adds every spec 3.3 column idempotently', () => {
    for (const c of [
      'title',
      'template_type',
      'sub_category',
      'parameter_format',
      'spec',
      'requested_category',
      'previous_category',
      'category_changed_at',
      'pending_category',
      'pending_category_at',
      'quality_score',
      'quality_updated_at',
      'rejection_info',
      'paused_until',
      'pause_reason',
      'disabled_at',
      'ttl_seconds',
      'library_template_name',
      'origin',
      'created_by_user_id',
      'submitted_by_user_id',
      'last_edited_by_user_id',
      'last_sent_by_user_id',
      'submitted_at',
      'first_approved_at',
      'last_edited_at',
      'last_sent_at',
      'meta_updated_at',
      'last_submit_error',
      'draft_version',
    ]) {
      expect(code).toMatch(new RegExp(`ADD COLUMN IF NOT EXISTS "${c}"`));
    }
    expect(code).toMatch(/"draft_version" integer DEFAULT 0 NOT NULL/);
  });

  it('points every user column at users with ON DELETE SET NULL', () => {
    for (const c of [
      'created_by_user_id',
      'submitted_by_user_id',
      'last_edited_by_user_id',
      'last_sent_by_user_id',
    ]) {
      expect(code).toMatch(
        new RegExp(
          `"${c}" uuid REFERENCES "users"\\("id"\\) ON DELETE SET NULL`,
        ),
      );
    }
  });

  it('makes meta_template_id nullable', () => {
    expect(code).toMatch(/ALTER COLUMN "meta_template_id" DROP NOT NULL;/);
  });

  it('creates the four tables IF NOT EXISTS', () => {
    for (const t of [
      'whatsapp_template_events',
      'whatsapp_template_name_locks',
      'whatsapp_waba_states',
      'whatsapp_saved_places',
    ]) {
      expect(code).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS "${t}"`));
    }
    // Events die with their template; the other FKs follow spec 3.4.
    expect(code).toMatch(
      /"template_id" uuid NOT NULL REFERENCES "whatsapp_message_templates"\("id"\) ON DELETE CASCADE/,
    );
    expect(code).toMatch(/PRIMARY KEY \("workspace_id", "waba_id"\)/);
    expect(code).toMatch(/"latitude" numeric\(9, 6\) NOT NULL/);
  });

  it('creates the new indexes IF NOT EXISTS', () => {
    for (const i of [
      'whatsapp_template_events_template_created_idx',
      'whatsapp_template_name_locks_uq',
      'whatsapp_saved_places_workspace_idx',
      'whatsapp_templates_ws_waba_name_lang_uq',
      'whatsapp_templates_ws_waba_name_idx',
    ]) {
      expect(code).toMatch(
        new RegExp(`CREATE (UNIQUE )?INDEX IF NOT EXISTS "${i}"`),
      );
    }
    expect(code).toMatch(/"template_id", "created_at" DESC/);
  });

  it('the only DELETE is the duplicate cleanup, keeping the lowest channel, mirror rows only', () => {
    const deletes = statementsOf(sql).filter((s) => /^DELETE/i.test(s));
    expect(deletes).toHaveLength(1);
    const del = deletes[0];
    expect(del).toMatch(
      /^DELETE FROM "whatsapp_message_templates" t USING "whatsapp_message_templates" k/,
    );
    for (const key of ['workspace_id', 'waba_id', 'name', 'language']) {
      expect(del).toContain(`t.${key} = k.${key}`);
    }
    expect(del).toMatch(/t\.channel_id > k\.channel_id/);
    // Never a draft, never a row Meta has not given an id.
    expect(del).toContain("t.status <> 'DRAFT'");
    expect(del).toContain("k.status <> 'DRAFT'");
    expect(del).toContain('t.meta_template_id IS NOT NULL');
    expect(del).toContain('k.meta_template_id IS NOT NULL');
  });

  it('builds the partial unique index BEFORE dropping the per-channel one', () => {
    const i = code.indexOf(
      'CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_templates_ws_waba_name_lang_uq"',
    );
    const d = code.indexOf(
      'DROP INDEX IF EXISTS "whatsapp_templates_channel_name_lang_uq"',
    );
    const del = code.search(/^DELETE FROM/m);
    expect(i).toBeGreaterThan(-1);
    expect(d).toBeGreaterThan(i);
    expect(del).toBeGreaterThan(-1);
    expect(del).toBeLessThan(i);
    expect(code).toMatch(
      /\("workspace_id", "waba_id", "name", "language"\)\s+WHERE "status" <> 'DRAFT';/,
    );
  });

  it('keeps the statement order: columns, tables, cleanup, index, drop', () => {
    const at = (needle: string | RegExp) =>
      typeof needle === 'string' ? code.indexOf(needle) : code.search(needle);
    const order = [
      'ADD COLUMN IF NOT EXISTS "title"',
      'ALTER COLUMN "meta_template_id" DROP NOT NULL',
      'CREATE TABLE IF NOT EXISTS "whatsapp_template_events"',
      'CREATE TABLE IF NOT EXISTS "whatsapp_saved_places"',
      /^DELETE FROM/m,
      'CREATE UNIQUE INDEX IF NOT EXISTS "whatsapp_templates_ws_waba_name_lang_uq"',
      'CREATE INDEX IF NOT EXISTS "whatsapp_templates_ws_waba_name_idx"',
      'DROP INDEX IF EXISTS "whatsapp_templates_channel_name_lang_uq"',
    ].map(at);
    expect(order.every((n) => n > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('drops nothing else', () => {
    const drops = [...code.matchAll(/\bDROP\b[^;]*/g)].map((m) =>
      m[0].replace(/\s+/g, ' ').trim(),
    );
    expect(drops).toEqual([
      'DROP NOT NULL',
      'DROP INDEX IF EXISTS "whatsapp_templates_channel_name_lang_uq"',
    ]);
    expect(code).not.toMatch(/\b(TRUNCATE|UPDATE|INSERT)\b/i);
    expect(code).not.toMatch(/DROP TABLE|DROP COLUMN/i);
  });
});

describe('0110 whatsapp template notification', () => {
  const files = readMigrations(join(process.cwd(), 'drizzle', 'migrations'));
  const file = files.find((f) => f.name === NAME_0110);
  const sql = file?.sql ?? '';

  it('is accepted by the runner and is the only 0110', () => {
    expect(file).toBeDefined();
    expect(findTransactionControl(sql)).toEqual([]);
    expect(files.filter((f) => f.name.startsWith('0110_'))).toHaveLength(1);
  });

  it('bounds its lock wait first', () => {
    expect(statementsOf(sql)[0]).toBe("SET LOCAL lock_timeout = '10s'");
  });

  it('adds only the enum value', () => {
    expect(statementsOf(sql)).toEqual([
      "SET LOCAL lock_timeout = '10s'",
      `ALTER TYPE "public"."notification_type" ADD VALUE IF NOT EXISTS 'whatsapp_template_update'`,
    ]);
  });
});

describe('Drizzle schema matches 0109 / 0110', () => {
  const cfg = getTableConfig(whatsappMessageTemplates);
  const col = (name: string) => cfg.columns.find((c) => c.name === name)!;

  it('the mirror table', () => {
    expect(col('meta_template_id').notNull).toBe(false);
    expect(col('draft_version')).toMatchObject({ notNull: true, default: 0 });
    expect(col('title').getSQLType()).toBe('varchar(512)');
    expect(col('spec').getSQLType()).toBe('jsonb');
    expect(col('paused_until').getSQLType()).toBe('timestamp with time zone');
    expect(col('ttl_seconds').getSQLType()).toBe('integer');
    for (const c of [
      'created_by_user_id',
      'submitted_by_user_id',
      'last_edited_by_user_id',
      'last_sent_by_user_id',
    ]) {
      expect(col(c).getSQLType()).toBe('uuid');
    }
    const fks = cfg.foreignKeys.map((f) => ({
      col: f.reference().columns.map((c) => c.name)[0],
      onDelete: f.onDelete,
    }));
    for (const c of [
      'created_by_user_id',
      'submitted_by_user_id',
      'last_edited_by_user_id',
      'last_sent_by_user_id',
    ]) {
      expect(fks).toContainEqual({ col: c, onDelete: 'set null' });
    }
  });

  it('swaps the per-channel unique index for the WABA-wide partial one', () => {
    const names = cfg.indexes.map((i) => i.config.name);
    expect(names).not.toContain('whatsapp_templates_channel_name_lang_uq');
    expect(names).toContain('whatsapp_templates_ws_waba_name_idx');
    const uq = cfg.indexes.find(
      (i) => i.config.name === 'whatsapp_templates_ws_waba_name_lang_uq',
    )!;
    expect(uq.config.unique).toBe(true);
    expect(uq.config.where).toBeDefined();
    expect(uq.config.columns.map((c) => (c as { name: string }).name)).toEqual([
      'workspace_id',
      'waba_id',
      'name',
      'language',
    ]);
  });

  it('names the two local statuses', () => {
    expect(WHATSAPP_TEMPLATE_LOCAL_STATUS).toEqual(['DRAFT', 'SUBMITTING']);
  });

  it('the four new tables', () => {
    const events = getTableConfig(whatsappTemplateEvents);
    expect(events.name).toBe('whatsapp_template_events');
    expect(
      events.foreignKeys.find(
        (f) => f.reference().columns[0].name === 'template_id',
      )!.onDelete,
    ).toBe('cascade');
    expect(events.indexes.map((i) => i.config.name)).toContain(
      'whatsapp_template_events_template_created_idx',
    );

    const locks = getTableConfig(whatsappTemplateNameLocks);
    const lockUq = locks.indexes.find(
      (i) => i.config.name === 'whatsapp_template_name_locks_uq',
    )!;
    expect(lockUq.config.unique).toBe(true);
    expect(
      lockUq.config.columns.map((c) => (c as { name: string }).name),
    ).toEqual(['waba_id', 'name', 'language']);

    const waba = getTableConfig(whatsappWabaStates);
    expect(waba.primaryKeys).toHaveLength(1);
    expect(waba.primaryKeys[0].columns.map((c) => c.name)).toEqual([
      'workspace_id',
      'waba_id',
    ]);

    const places = getTableConfig(whatsappSavedPlaces);
    const lat = places.columns.find((c) => c.name === 'latitude')!;
    expect(lat.getSQLType()).toBe('numeric(9, 6)');
    expect(lat.dataType).toBe('number');
    expect(places.indexes.map((i) => i.config.name)).toContain(
      'whatsapp_saved_places_workspace_idx',
    );
  });

  it('the notification type', () => {
    expect(NOTIFICATION_TYPES).toContain('whatsapp_template_update');
  });
});
