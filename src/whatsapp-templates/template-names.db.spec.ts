import type { PoolClient } from 'pg';
import { describeDb, withRollbackDb } from '../planner/testing/rollback-db';
import { TemplateNamesService } from './template-names.service';
import type { WabaResolver } from './waba-resolver.service';

/**
 * addLock against a real, LOCAL Postgres (PLANNER_DB_TESTS=1, --runInBand).
 * The harness refuses any non-local DATABASE_URL, and every case runs in a
 * transaction that is always rolled back. The owner's own `schedura` database
 * is refused here too.
 */
const MIGRATIONS = [
  '0109_whatsapp_templates_lifecycle.sql',
  '0110_whatsapp_template_notification.sql',
];
const WABA = 'waba-lock-1';
const DAY = 24 * 60 * 60 * 1000;

describeDb('TemplateNamesService.addLock (database)', () => {
  beforeAll(() => {
    const url = process.env.DATABASE_URL;
    const name = url
      ? decodeURIComponent(new URL(url).pathname.replace(/^\//, ''))
      : '';
    if (name.toLowerCase() === 'schedura') {
      throw new Error(
        'Refusing to run DB specs against the "schedura" database.',
      );
    }
  });

  async function locks(client: PoolClient) {
    const r = await client.query<{ locked_until: Date; source: string }>(
      `SELECT locked_until, source FROM whatsapp_template_name_locks
        WHERE waba_id = $1 AND name = 'weekend_box' AND language = 'en_US'`,
      [WABA],
    );
    return r.rows;
  }

  const lock = (
    lockedUntil: Date,
    source: 'deleted_here' | 'deleted_elsewhere' | 'meta_refused',
  ) => ({
    wabaId: WABA,
    name: 'weekend_box',
    language: 'en_US',
    lockedUntil,
    source,
  });

  it('addLock keeps the later locked_until', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const service = new TemplateNamesService(db, {} as WabaResolver);
      const now = Date.now();
      const later = new Date(now + 30 * DAY);
      const sooner = new Date(now + 10 * DAY);

      await service.addLock(db, lock(later, 'deleted_here'));
      await service.addLock(db, lock(sooner, 'meta_refused'));

      const rows = await locks(client);
      expect(rows).toHaveLength(1);
      expect(rows[0].locked_until.getTime()).toBe(later.getTime());
      expect(rows[0].source).toBe('deleted_here');
    });
  });

  it('a longer lock extends it and takes over the source', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const service = new TemplateNamesService(db, {} as WabaResolver);
      const now = Date.now();
      const sooner = new Date(now + 10 * DAY);
      const later = new Date(now + 30 * DAY);

      await service.addLock(db, lock(sooner, 'meta_refused'));
      await service.addLock(db, lock(later, 'deleted_elsewhere'));

      const rows = await locks(client);
      expect(rows).toHaveLength(1);
      expect(rows[0].locked_until.getTime()).toBe(later.getTime());
      expect(rows[0].source).toBe('deleted_elsewhere');
    });
  });

  it('check answers with the latest lock of any language', async () => {
    await withRollbackDb(MIGRATIONS, async (db) => {
      const resolver = {
        listWabas: () => Promise.resolve([{ wabaId: WABA, channels: [] }]),
      } as unknown as WabaResolver;
      const service = new TemplateNamesService(db, resolver);
      const now = Date.now();
      const later = new Date(now + 25 * DAY);

      await service.addLock(db, lock(new Date(now + 5 * DAY), 'deleted_here'));
      await service.addLock(db, {
        ...lock(later, 'deleted_elsewhere'),
        language: 'ar',
      });
      // An expired lock on another language must not count.
      await service.addLock(db, {
        ...lock(new Date(now - DAY), 'meta_refused'),
        language: 'fr',
      });

      const r = await service.check('00000000-0000-0000-0000-000000000000', {
        wabaId: WABA,
        name: 'weekend_box',
        language: 'en_US',
      });
      expect(r.state).toBe('locked');
      expect(r.lockedUntil).toBe(later.toISOString());
    });
  });
});
