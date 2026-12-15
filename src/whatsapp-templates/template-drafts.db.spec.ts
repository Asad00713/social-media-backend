import type { PoolClient } from 'pg';
import { describeDb, withRollbackDb } from '../planner/testing/rollback-db';
import type { DbType } from '../drizzle/db';
import type { CreateDraftDto } from './dto/create-draft.dto';
import { TemplateDraftsService } from './template-drafts.service';
import { TemplateEventsService } from './template-events.service';
import { TemplateNamesService } from './template-names.service';
import { TemplateReadService } from './template-read.service';
import type { TemplateSyncService } from './template-sync.service';
import type { TemplateSpec } from './types/template-spec.types';
import type { WabaResolver } from './waba-resolver.service';

/**
 * Drafts against a real, LOCAL Postgres (PLANNER_DB_TESTS=1, --runInBand).
 * The harness refuses any non-local DATABASE_URL and the owner's `schedura`
 * database; every case runs in a transaction that is rolled back. Nothing
 * here calls Meta: the resolver is a stub and no Graph client is built.
 */
const MIGRATIONS = [
  '0109_whatsapp_templates_lifecycle.sql',
  '0110_whatsapp_template_notification.sql',
];

const rand = () => Math.random().toString(36).slice(2, 10);

const SPEC: TemplateSpec = {
  version: 1,
  category: 'MARKETING',
  type: 'DEFAULT',
  parameterFormat: 'POSITIONAL',
  header: null,
  body: { text: 'Hello {{1}}' },
  footer: null,
  buttons: [],
  variables: [],
  carousel: null,
  catalog: null,
  callPermission: false,
  otp: null,
  ttlSeconds: null,
  categoryHintDismissedFor: null,
};

interface World {
  userId: string;
  wsA: string;
  wsB: string;
  chanA: number;
  waba: string;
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
  const wsA = await workspace();
  const wsB = await workspace();
  const c = await client.query<{ id: string }>(
    `INSERT INTO social_media_channels
       (workspace_id, platform, account_type, platform_account_id, account_name, access_token, connected_by_user_id)
     VALUES ($1, 'whatsapp', 'business', $2, $2, 'x', $3) RETURNING id`,
    [wsA, `wa-${rand()}`, userId],
  );
  return {
    userId,
    wsA,
    wsB,
    chanA: Number(c.rows[0].id),
    waba: `waba-${rand()}`,
  };
}

function services(db: DbType, w: World) {
  const resolver = {
    listWabas: () => Promise.resolve([{ wabaId: w.waba, channels: [] }]),
    resolveActing: () =>
      Promise.resolve({
        channelId: w.chanA,
        accessToken: 'unused',
        phoneNumberIds: ['p1'],
      }),
  } as unknown as WabaResolver;
  const idleSync = {
    isSyncing: () => false,
    syncWaba: () => Promise.resolve({ synced: 0, skipped: true }),
  } as unknown as TemplateSyncService;
  const reads = new TemplateReadService(db, resolver, idleSync);
  return new TemplateDraftsService(
    db,
    resolver,
    new TemplateEventsService(db),
    new TemplateNamesService(db, resolver),
    reads,
  );
}

const createDto = (w: World, over: Partial<CreateDraftDto> = {}) =>
  ({
    wabaId: w.waba,
    title: 'Weekend box',
    name: 'weekend_box',
    language: 'en_US',
    spec: SPEC,
    ...over,
  }) as CreateDraftDto;

const VIEWER = { canManage: true };

describeDb('TemplateDraftsService (database)', () => {
  it('two concurrent PATCHes with the same version: exactly one wins', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const drafts = services(db, w);
      const created = await drafts.create(
        w.wsA,
        w.userId,
        createDto(w),
        VIEWER,
      );

      // Both saves start before either finishes. A read-then-write would let
      // both read version 0 and both write; the conditional UPDATE lets one.
      const results = await Promise.allSettled([
        drafts.update(w.wsA, w.userId, created.id, {
          draftVersion: 0,
          title: 'From tab A',
        }),
        drafts.update(w.wsA, w.userId, created.id, {
          draftVersion: 0,
          title: 'From tab B',
        }),
      ]);

      const won = results.filter((r) => r.status === 'fulfilled');
      const lost = results.filter((r) => r.status === 'rejected');
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(1);
      expect(
        (won[0] as PromiseFulfilledResult<{ draftVersion: number }>).value
          .draftVersion,
      ).toBe(1);
      expect((lost[0] as PromiseRejectedResult).reason).toMatchObject({
        response: {
          code: 'DRAFT_CHANGED',
          details: { current: { draftVersion: 1 } },
        },
      });

      const stored = await client.query<{
        draft_version: number;
        title: string;
      }>(
        `SELECT draft_version, title FROM whatsapp_message_templates WHERE id = $1`,
        [created.id],
      );
      expect(stored.rows[0].draft_version).toBe(1);
      expect(['From tab A', 'From tab B']).toContain(stored.rows[0].title);
    });
  });

  it('create stores a DRAFT at version 0 with its draft_created event', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const drafts = services(db, w);
      const created = await drafts.create(
        w.wsA,
        w.userId,
        createDto(w, { language: 'en-US', title: '', name: '' }),
        VIEWER,
      );
      expect(created).toMatchObject({
        status: 'DRAFT',
        draftVersion: 0,
        metaTemplateId: null,
        language: 'en_US',
      });

      const row = await client.query<Record<string, unknown>>(
        `SELECT status, channel_id, category, template_type, parameter_format, created_by_user_id
           FROM whatsapp_message_templates WHERE id = $1`,
        [created.id],
      );
      expect(row.rows[0]).toMatchObject({
        status: 'DRAFT',
        channel_id: String(w.chanA),
        category: 'MARKETING',
        template_type: 'DEFAULT',
        parameter_format: 'POSITIONAL',
        created_by_user_id: w.userId,
      });
      const events = await client.query<{ type: string; data: unknown }>(
        `SELECT type, data FROM whatsapp_template_events WHERE template_id = $1`,
        [created.id],
      );
      expect(events.rows).toEqual([
        { type: 'draft_created', data: { via: 'new' } },
      ]);
    });
  });

  it('two drafts may share an empty name (drafts are exempt from uniqueness)', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const drafts = services(db, w);
      await drafts.create(w.wsA, w.userId, createDto(w, { name: '' }), VIEWER);
      await expect(
        drafts.create(w.wsA, w.userId, createDto(w, { name: '' }), VIEWER),
      ).resolves.toMatchObject({ status: 'DRAFT' });
    });
  });

  it('PATCH: another workspace’s draft is TEMPLATE_NOT_FOUND; a Meta row is NOT_A_DRAFT', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const drafts = services(db, w);
      const created = await drafts.create(
        w.wsA,
        w.userId,
        createDto(w),
        VIEWER,
      );

      await expect(
        drafts.update(w.wsB, w.userId, created.id, { draftVersion: 0 }),
      ).rejects.toMatchObject({ response: { code: 'TEMPLATE_NOT_FOUND' } });

      await client.query(
        `UPDATE whatsapp_message_templates SET status = 'PENDING', meta_template_id = 'hsm-1' WHERE id = $1`,
        [created.id],
      );
      await expect(
        drafts.update(w.wsA, w.userId, created.id, { draftVersion: 0 }),
      ).rejects.toMatchObject({ response: { code: 'NOT_A_DRAFT' } });
    });
  });

  it('deleteDraft removes the row and its events; another workspace cannot', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const drafts = services(db, w);
      const created = await drafts.create(
        w.wsA,
        w.userId,
        createDto(w),
        VIEWER,
      );

      await expect(drafts.deleteDraft(w.wsB, created.id)).rejects.toMatchObject(
        { response: { code: 'TEMPLATE_NOT_FOUND' } },
      );
      await drafts.deleteDraft(w.wsA, created.id);

      const left = await client.query(
        `SELECT 1 FROM whatsapp_message_templates WHERE id = $1
         UNION ALL SELECT 1 FROM whatsapp_template_events WHERE template_id = $1`,
        [created.id],
      );
      expect(left.rowCount).toBe(0);
    });
  });
});
