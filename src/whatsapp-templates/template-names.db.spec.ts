import type { PoolClient } from 'pg';
import { describeDb, withRollbackDb } from '../planner/testing/rollback-db';
import { TemplateNamesService } from './template-names.service';
import type { WabaResolver } from './waba-resolver.service';

/**
 * addLock against a real, LOCAL Postgres (PLANNER_DB_TESTS=1, --runInBand).
 * The harness refuses any non-local DATABASE_URL, and every case runs in a
 * transaction that is always rolled back. The harness also refuses the owner's
 * own `schedura` database (assertLocalDatabase).
 */
const MIGRATIONS = [
  '0109_whatsapp_templates_lifecycle.sql',
  '0110_whatsapp_template_notification.sql',
];
const WABA = 'waba-lock-1';
const DAY = 24 * 60 * 60 * 1000;

describeDb('TemplateNamesService.addLock (database)', () => {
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

  // ---- check(): the name rules against real rows -------------------------
  // The unit spec stubs the db, so it cannot tell a WHERE clause from none.
  // Each case below fails if the condition it names is deleted.

  const rand = () => Math.random().toString(36).slice(2, 10);

  interface World {
    userId: string;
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
      userId,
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
      language: string;
      status: string;
      name?: string;
    },
  ): Promise<string> {
    const r = await client.query<{ id: string }>(
      `INSERT INTO whatsapp_message_templates
         (workspace_id, channel_id, waba_id, meta_template_id, name, language, category, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'UTILITY', $7) RETURNING id`,
      [
        t.workspaceId,
        t.channelId,
        t.wabaId,
        t.status === 'DRAFT' ? null : `meta-${rand()}`,
        t.name ?? 'weekend_box',
        t.language,
        t.status,
      ],
    );
    return r.rows[0].id;
  }

  /** The event that makes a draft an "Add language" draft. */
  async function addLanguageEvent(
    client: PoolClient,
    templateId: string,
    workspaceId: string,
  ) {
    await client.query(
      `INSERT INTO whatsapp_template_events (template_id, workspace_id, type, data)
       VALUES ($1, $2, 'draft_created', '{"via":"add_language"}'::jsonb)`,
      [templateId, workspaceId],
    );
  }

  /** A resolver that knows every WABA of the world, in any workspace. */
  const resolverFor = (...wabaIds: string[]) =>
    ({
      listWabas: () =>
        Promise.resolve(wabaIds.map((wabaId) => ({ wabaId, channels: [] }))),
    }) as unknown as WabaResolver;

  it('a DRAFT with the same name does not make it taken', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        language: 'en_US',
        status: 'DRAFT',
      });
      const service = new TemplateNamesService(db, resolverFor(w.wabaA));

      const r = await service.check(w.wsA, {
        wabaId: w.wabaA,
        name: 'weekend_box',
        language: 'en_US',
      });
      expect(r).toEqual({
        name: 'weekend_box',
        state: 'available',
        lockedUntil: null,
        taken: null,
      });
    });
  });

  it('an APPROVED row of the same workspace and WABA makes it taken', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        language: 'en_US',
        status: 'APPROVED',
      });
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        language: 'ar',
        status: 'PENDING',
      });
      const service = new TemplateNamesService(db, resolverFor(w.wabaA));

      const r = await service.check(w.wsA, {
        wabaId: w.wabaA,
        name: 'weekend_box',
        language: 'en_US',
      });
      expect(r.state).toBe('taken');
      expect(r.taken).toEqual({
        groupKey: `${w.wabaA}:weekend_box`,
        languages: ['ar', 'en_US'],
      });
    });
  });

  it('an APPROVED row with a different name in the same workspace and WABA leaves it available', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      // Same workspace, WABA and language: only the name differs.
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        language: 'en_US',
        status: 'APPROVED',
        name: 'order_update',
      });
      const service = new TemplateNamesService(db, resolverFor(w.wabaA));

      const r = await service.check(w.wsA, {
        wabaId: w.wabaA,
        name: 'weekend_box',
        language: 'en_US',
      });
      expect(r.state).toBe('available');
      expect(r.taken).toBeNull();
    });
  });

  it('the same name in another workspace is available', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      // Same WABA id on purpose: only the workspace differs.
      await template(client, {
        workspaceId: w.wsB,
        channelId: w.chanB,
        wabaId: w.wabaA,
        language: 'en_US',
        status: 'APPROVED',
      });
      const service = new TemplateNamesService(db, resolverFor(w.wabaA));

      const r = await service.check(w.wsA, {
        wabaId: w.wabaA,
        name: 'weekend_box',
        language: 'en_US',
      });
      expect(r.state).toBe('available');
      expect(r.taken).toBeNull();
    });
  });

  it('the same name in another WABA is available', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaB,
        language: 'en_US',
        status: 'APPROVED',
      });
      const service = new TemplateNamesService(
        db,
        resolverFor(w.wabaA, w.wabaB),
      );

      const r = await service.check(w.wsA, {
        wabaId: w.wabaA,
        name: 'weekend_box',
        language: 'en_US',
      });
      expect(r.state).toBe('available');
      expect(r.taken).toBeNull();
    });
  });

  it('add-language mode: only (name, language) counts', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        language: 'ar',
        status: 'APPROVED',
      });
      const draftId = await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        language: 'en_US',
        status: 'DRAFT',
      });
      await addLanguageEvent(client, draftId, w.wsA);
      const service = new TemplateNamesService(db, resolverFor(w.wabaA));
      const base = {
        wabaId: w.wabaA,
        name: 'weekend_box',
        excludeId: draftId,
      };

      const sameLanguage = await service.check(w.wsA, {
        ...base,
        language: 'ar',
      });
      expect(sameLanguage.state).toBe('taken');
      expect(sameLanguage.taken?.languages).toEqual(['ar']);

      const newLanguage = await service.check(w.wsA, {
        ...base,
        language: 'en_US',
      });
      expect(newLanguage.state).toBe('available');
      expect(newLanguage.taken).toBeNull();

      // Without excludeId (a brand-new template) the name alone is taken.
      const brandNew = await service.check(w.wsA, {
        wabaId: w.wabaA,
        name: 'weekend_box',
        language: 'en_US',
      });
      expect(brandNew.state).toBe('taken');
    });
  });

  it('add-language mode also scopes the name lock to its language', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const draftId = await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        language: 'en_US',
        status: 'DRAFT',
      });
      await addLanguageEvent(client, draftId, w.wsA);
      const service = new TemplateNamesService(db, resolverFor(w.wabaA));
      const until = new Date(Date.now() + 20 * DAY);
      await service.addLock(db, {
        wabaId: w.wabaA,
        name: 'weekend_box',
        language: 'ar',
        lockedUntil: until,
        source: 'deleted_here',
      });
      const q = { wabaId: w.wabaA, name: 'weekend_box', language: 'en_US' };

      const addLanguage = await service.check(w.wsA, {
        ...q,
        excludeId: draftId,
      });
      expect(addLanguage.state).toBe('available');

      const brandNew = await service.check(w.wsA, q);
      expect(brandNew.state).toBe('locked');
      expect(brandNew.lockedUntil).toBe(until.toISOString());
    });
  });

  it('an excludeId from another WABA or workspace is not add-language mode', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        language: 'ar',
        status: 'APPROVED',
      });
      const otherWaba = await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaB,
        language: 'en_US',
        status: 'DRAFT',
      });
      const otherWorkspace = await template(client, {
        workspaceId: w.wsB,
        channelId: w.chanB,
        wabaId: w.wabaA,
        language: 'en_US',
        status: 'DRAFT',
      });
      await addLanguageEvent(client, otherWaba, w.wsA);
      await addLanguageEvent(client, otherWorkspace, w.wsB);
      const service = new TemplateNamesService(
        db,
        resolverFor(w.wabaA, w.wabaB),
      );

      for (const excludeId of [otherWaba, otherWorkspace]) {
        const r = await service.check(w.wsA, {
          wabaId: w.wabaA,
          name: 'weekend_box',
          language: 'en_US',
          excludeId,
        });
        // A real add-language draft would be `available` here (only `ar` is
        // taken); name-only mode sees the `ar` row and says taken.
        expect(r.state).toBe('taken');
      }
    });
  });
});
