import type { PoolClient } from 'pg';
import { describeDb, withRollbackDb } from '../../planner/testing/rollback-db';
import { SavedPlacesService } from './saved-places.service';

/**
 * Saved places on a real database (localhost only, `PLANNER_DB_TESTS=1`,
 * `--runInBand`). Every case runs in a transaction that is rolled back.
 */
const MIGRATIONS = [
  '0109_whatsapp_templates_lifecycle.sql',
  '0110_whatsapp_template_notification.sql',
];

const rand = () => Math.random().toString(36).slice(2, 10);

async function workspaceOf(
  client: PoolClient,
): Promise<{ ws: string; userId: string }> {
  const u = await client.query<{ id: string }>(
    `INSERT INTO users (email, name) VALUES ($1, 'Asad') RETURNING id`,
    [`u-${rand()}@example.com`],
  );
  const userId = u.rows[0].id;
  const w = await client.query<{ id: string }>(
    `INSERT INTO workspace (name, slug, owner_id) VALUES ('w', $1, $2) RETURNING id`,
    [`w-${rand()}`, userId],
  );
  return { ws: w.rows[0].id, userId };
}

describeDb('SavedPlacesService (database)', () => {
  it('lists only this workspace’s places, by name, with numbers for the coordinates', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const a = await workspaceOf(client);
      const b = await workspaceOf(client);
      const service = new SavedPlacesService(db);

      await service.create(a.ws, a.userId, {
        name: 'warehouse',
        address: '1 Dock Rd',
        latitude: 51.5,
        longitude: -0.12,
      });
      await service.create(a.ws, a.userId, {
        name: 'Daybreak Roasters',
        address: '12 Mott St, New York',
        latitude: 40.7128,
        longitude: -180,
      });
      await service.create(b.ws, b.userId, {
        name: 'Another workspace’s shop',
        address: '9 Elm St',
        latitude: 10,
        longitude: 10,
      });

      const { places } = await service.list(a.ws);
      expect(places.map((x) => x.name)).toEqual([
        'Daybreak Roasters',
        'warehouse',
      ]);
      expect(places[0]).toEqual({
        id: expect.any(String),
        name: 'Daybreak Roasters',
        address: '12 Mott St, New York',
        latitude: 40.7128,
        longitude: -180,
      });
      expect(typeof places[0].latitude).toBe('number');

      const other = await service.list(b.ws);
      expect(other.places.map((x) => x.name)).toEqual([
        'Another workspace’s shop',
      ]);

      const r = await client.query<{ created_by_user_id: string }>(
        `SELECT created_by_user_id FROM whatsapp_saved_places WHERE id = $1`,
        [places[0].id],
      );
      expect(r.rows[0].created_by_user_id).toBe(a.userId);
    });
  });
});
