import type { PoolClient } from 'pg';
import { describeDb, withRollbackDb } from '../planner/testing/rollback-db';
import { TemplateEventsService } from './template-events.service';
import { TemplateReadService } from './template-read.service';
import type { TemplateSyncService } from './template-sync.service';
import type { WabaResolver } from './waba-resolver.service';
import type { ListTemplatesQuery } from './dto/list-templates.query';

/**
 * The read service's WHERE clauses against a real, LOCAL Postgres
 * (PLANNER_DB_TESTS=1, --runInBand). The unit spec's stub reads WHERE
 * parameters only; each case here fails if the condition it names is
 * deleted. The harness refuses any non-local DATABASE_URL and the owner's own
 * `schedura` database; every case runs in a transaction that is rolled back.
 */
const MIGRATIONS = [
  '0109_whatsapp_templates_lifecycle.sql',
  '0110_whatsapp_template_notification.sql',
];

const rand = () => Math.random().toString(36).slice(2, 10);

interface World {
  wsA: string;
  wsB: string;
  chanA: string;
  chanB: string;
  wabaA: string;
  wabaB: string;
}

async function world(client: PoolClient): Promise<World> {
  const u = await client.query<{ id: string }>(
    `INSERT INTO users (email, name) VALUES ($1, 'Asad') RETURNING id`,
    [`u-${rand()}@example.com`],
  );
  const userId = u.rows[0].id;
  const workspace = async (): Promise<string> => {
    const w = await client.query<{ id: string }>(
      `INSERT INTO workspace (name, slug, owner_id) VALUES ('w', $1, $2) RETURNING id`,
      [`w-${rand()}`, userId],
    );
    return w.rows[0].id;
  };
  const channel = async (workspaceId: string): Promise<string> => {
    const c = await client.query<{ id: string }>(
      `INSERT INTO social_media_channels
         (workspace_id, platform, account_type, platform_account_id, account_name, access_token, connected_by_user_id)
       VALUES ($1, 'whatsapp', 'business', $2, $2, 'x', $3) RETURNING id`,
      [workspaceId, `wa-${rand()}`, userId],
    );
    return c.rows[0].id;
  };
  const wsA = await workspace();
  const wsB = await workspace();
  return {
    wsA,
    wsB,
    chanA: await channel(wsA),
    chanB: await channel(wsB),
    wabaA: `waba-a-${rand()}`,
    wabaB: `waba-b-${rand()}`,
  };
}

async function template(
  client: PoolClient,
  t: {
    workspaceId: string;
    channelId: string;
    wabaId: string;
    name: string;
    language?: string;
    status?: string;
    createdAt?: string;
  },
): Promise<string> {
  const status = t.status ?? 'APPROVED';
  const r = await client.query<{ id: string }>(
    `INSERT INTO whatsapp_message_templates
       (workspace_id, channel_id, waba_id, meta_template_id, name, language, category, status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'UTILITY', $7, COALESCE($8::timestamptz, now())) RETURNING id`,
    [
      t.workspaceId,
      t.channelId,
      t.wabaId,
      status === 'DRAFT' ? null : `meta-${rand()}`,
      t.name,
      t.language ?? 'en_US',
      status,
      t.createdAt ?? null,
    ],
  );
  return r.rows[0].id;
}

/** A resolver that knows the given WABAs (no channels needed for reads). */
const resolverFor = (...wabaIds: string[]) =>
  ({
    listWabas: () =>
      Promise.resolve(wabaIds.map((wabaId) => ({ wabaId, channels: [] }))),
  }) as unknown as WabaResolver;

const idleSync = {
  isSyncing: () => false,
  syncWaba: () => Promise.resolve({ synced: 0, skipped: true }),
} as unknown as TemplateSyncService;

const VIEWER = { canManage: true };

describeDb('TemplateReadService (database)', () => {
  it('findRowInWorkspace: own row found; another workspace’s and a DELETED row are TEMPLATE_NOT_FOUND', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const own = await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        name: 'weekend_box',
      });
      const foreign = await template(client, {
        workspaceId: w.wsB,
        channelId: w.chanB,
        wabaId: w.wabaB,
        name: 'weekend_box',
      });
      const deleted = await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        name: 'gone_box',
        status: 'DELETED',
      });
      const service = new TemplateReadService(
        db,
        resolverFor(w.wabaA),
        idleSync,
      );

      expect((await service.findRowInWorkspace(w.wsA, own)).id).toBe(own);
      for (const id of [foreign, deleted]) {
        await expect(
          service.findRowInWorkspace(w.wsA, id),
        ).rejects.toMatchObject({
          response: { code: 'TEMPLATE_NOT_FOUND' },
        });
      }
    });
  });

  it('the list reads only this workspace’s rows of the chosen WABA', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        name: 'mine',
      });
      // Same WABA connected in another workspace: not ours to list.
      await template(client, {
        workspaceId: w.wsB,
        channelId: w.chanB,
        wabaId: w.wabaA,
        name: 'theirs',
      });
      // Our workspace, another WABA.
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaB,
        name: 'other_waba',
      });
      const service = new TemplateReadService(
        db,
        resolverFor(w.wabaA, w.wabaB),
        idleSync,
      );

      const out = await service.listGroups(
        w.wsA,
        { wabaId: w.wabaA } as ListTemplatesQuery,
        VIEWER,
      );
      expect(out.groups.map((g) => g.name)).toEqual(['mine']);
      expect(out.counts.all).toBe(1);
    });
  });

  it('a group is the rows of (workspace, WABA, name), primary first', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const en = await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        name: 'weekend_box',
        createdAt: '2026-12-01T10:00:00Z',
      });
      const ar = await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        name: 'weekend_box',
        language: 'ar',
        status: 'DRAFT',
        createdAt: '2026-12-02T10:00:00Z',
      });
      // Same name: another WABA, another workspace, and a DELETED sibling.
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaB,
        name: 'weekend_box',
        language: 'fr',
      });
      await template(client, {
        workspaceId: w.wsB,
        channelId: w.chanB,
        wabaId: w.wabaA,
        name: 'weekend_box',
        language: 'de',
      });
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        name: 'weekend_box',
        language: 'es',
        status: 'DELETED',
      });
      // A different name in the same WABA.
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        name: 'other_box',
      });
      const service = new TemplateReadService(
        db,
        resolverFor(w.wabaA),
        idleSync,
      );

      const out = await service.getGroup(w.wsA, ar, VIEWER);
      expect(out.languages.map((l) => l.id)).toEqual([en, ar]);
      expect(out.account).toEqual({ wabaId: w.wabaA, name: null });
    });
  });

  it('edited + status_changed recorded in one transaction come back in write order', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        name: 'weekend_box',
        status: 'PENDING',
      });
      const events = new TemplateEventsService(db);
      // One transaction: the column default now() would give both one time.
      await db.transaction(async (tx) => {
        await events.record(tx, {
          templateId: id,
          workspaceId: w.wsA,
          type: 'edited',
          data: { countsTowardQuota: true },
        });
        await events.record(tx, {
          templateId: id,
          workspaceId: w.wsA,
          type: 'status_changed',
          fromStatus: 'APPROVED',
          toStatus: 'PENDING',
        });
      });

      const stored = await client.query<{ type: string }>(
        `SELECT type FROM whatsapp_template_events
          WHERE template_id = $1 ORDER BY created_at`,
        [id],
      );
      expect(stored.rows.map((r) => r.type)).toEqual([
        'edited',
        'status_changed',
      ]);

      // History hides the PENDING the edit already announced; it could only
      // show if the two came back the other way round.
      const service = new TemplateReadService(
        db,
        resolverFor(w.wabaA),
        idleSync,
      );
      const detail = await service.getLanguageDetail(w.wsA, id, VIEWER);
      expect(detail.history.map((h) => h.type)).toEqual(['edited']);
    });
  });
});
