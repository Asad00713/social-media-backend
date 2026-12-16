import type { PoolClient } from 'pg';
import { eq } from 'drizzle-orm';
import {
  describeDb,
  withRollbackDb,
  type DbType,
} from '../planner/testing/rollback-db';
import { whatsappMessageTemplates } from '../drizzle/schema/whatsapp-templates.schema';
import type { NotificationEmitterService } from '../notifications/notification-emitter.service';
import { TemplateNotifyService } from './template-notify.service';

/**
 * The "other active language" lookup of an APPROVED notification, against a
 * real, LOCAL Postgres (PLANNER_DB_TESTS=1, --runInBand). The unit spec stubs
 * the db, so it cannot tell a WHERE, ORDER BY or LIMIT from none. Each case
 * below fails if the condition it names is deleted. Every case runs in a
 * transaction that is always rolled back; the harness refuses any non-local
 * host and the owner's own `schedura` database.
 */

// Nothing here reaches the network. Both fetches are stubbed anyway so a stray
// import that tries fails loudly instead of calling out.
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () =>
    Promise.reject(new Error('undici fetch is stubbed in this spec')),
}));
const originalFetch = global.fetch;
beforeAll(() => {
  global.fetch = jest
    .fn()
    .mockRejectedValue(new Error('fetch is stubbed in this spec')) as never;
});
afterAll(() => {
  global.fetch = originalFetch;
});

const MIGRATIONS = [
  '0109_whatsapp_templates_lifecycle.sql',
  '0110_whatsapp_template_notification.sql',
];

describeDb('TemplateNotifyService other active language (database)', () => {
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

  /** Inserts one row with an explicit created_at: inside one transaction
   *  `now()` is the same for every row, so the order would otherwise tie. */
  async function template(
    client: PoolClient,
    t: {
      workspaceId: string;
      channelId: string;
      wabaId: string;
      language: string;
      status: string;
      createdAt: string;
      name?: string;
      submittedBy?: string;
    },
  ): Promise<string> {
    const r = await client.query<{ id: string }>(
      `INSERT INTO whatsapp_message_templates
         (workspace_id, channel_id, waba_id, meta_template_id, name, language,
          category, status, created_at, submitted_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'UTILITY', $7, $8, $9) RETURNING id`,
      [
        t.workspaceId,
        t.channelId,
        t.wabaId,
        `meta-${rand()}`,
        t.name ?? 'weekend_box',
        t.language,
        t.status,
        t.createdAt,
        t.submittedBy ?? null,
      ],
    );
    return r.rows[0].id;
  }

  /** The newly approved en_US row of workspace A / WABA A. */
  async function target(
    client: PoolClient,
    w: World,
    createdAt = '2026-06-01T00:00:00Z',
  ): Promise<string> {
    return template(client, {
      workspaceId: w.wsA,
      channelId: w.chanA,
      wabaId: w.wabaA,
      language: 'en_US',
      status: 'APPROVED',
      createdAt,
      submittedBy: w.userId,
    });
  }

  /** Notifies APPROVED for `id` and returns metadata.otherActiveLanguage. */
  async function otherActiveLanguage(db: DbType, id: string): Promise<unknown> {
    const emitter = {
      whatsappTemplateUpdate: jest.fn().mockResolvedValue({ id: 'n1' }),
    };
    const service = new TemplateNotifyService(
      db,
      emitter as unknown as NotificationEmitterService,
    );
    const [row] = await db
      .select()
      .from(whatsappMessageTemplates)
      .where(eq(whatsappMessageTemplates.id, id));
    await service.notify(row, 'APPROVED');
    // notify swallows a failed query; a missing call fails the case loudly.
    expect(emitter.whatsappTemplateUpdate).toHaveBeenCalledTimes(1);
    const options = emitter.whatsappTemplateUpdate.mock.calls[0][3] as {
      metadata: Record<string, unknown>;
    };
    return options.metadata.otherActiveLanguage;
  }

  it('an active language of the same name, workspace and WABA is found', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        language: 'ar',
        status: 'APPROVED',
        createdAt: '2026-01-01T00:00:00Z',
      });
      const id = await target(client, w);

      expect(await otherActiveLanguage(db, id)).toBe('ar');
    });
  });

  it('another workspace does not count (workspace scoping)', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      // Same WABA id and name on purpose: only the workspace differs.
      await template(client, {
        workspaceId: w.wsB,
        channelId: w.chanB,
        wabaId: w.wabaA,
        language: 'ar',
        status: 'APPROVED',
        createdAt: '2026-01-01T00:00:00Z',
      });
      const id = await target(client, w);

      expect(await otherActiveLanguage(db, id)).toBeNull();
    });
  });

  it('another WABA does not count (WABA scoping)', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaB,
        language: 'ar',
        status: 'APPROVED',
        createdAt: '2026-01-01T00:00:00Z',
      });
      const id = await target(client, w);

      expect(await otherActiveLanguage(db, id)).toBeNull();
    });
  });

  it('another name does not count (name scoping)', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        language: 'ar',
        status: 'APPROVED',
        createdAt: '2026-01-01T00:00:00Z',
        name: 'order_update',
      });
      const id = await target(client, w);

      expect(await otherActiveLanguage(db, id)).toBeNull();
    });
  });

  it('the row itself is never its own other language (ne language)', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      // The target is the earliest active row: without ne(language) it would
      // win the ORDER BY and answer with its own en_US.
      const id = await target(client, w, '2026-01-01T00:00:00Z');
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        language: 'ar',
        status: 'APPROVED',
        createdAt: '2026-03-01T00:00:00Z',
      });

      expect(await otherActiveLanguage(db, id)).toBe('ar');
    });
  });

  it.each(['APPROVED', 'REINSTATED', 'UNARCHIVED'])(
    'a %s language counts as active',
    async (status) => {
      await withRollbackDb(MIGRATIONS, async (db, client) => {
        const w = await world(client);
        await template(client, {
          workspaceId: w.wsA,
          channelId: w.chanA,
          wabaId: w.wabaA,
          language: 'ar',
          status,
          createdAt: '2026-01-01T00:00:00Z',
        });
        const id = await target(client, w);

        expect(await otherActiveLanguage(db, id)).toBe('ar');
      });
    },
  );

  it('a PENDING language does not count', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        language: 'ar',
        status: 'PENDING',
        createdAt: '2026-01-01T00:00:00Z',
      });
      const id = await target(client, w);

      expect(await otherActiveLanguage(db, id)).toBeNull();
    });
  });

  it('the earliest-created language wins when two qualify', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      // Inserted newest first, so heap order alone would answer `fr`.
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        language: 'fr',
        status: 'APPROVED',
        createdAt: '2026-02-01T00:00:00Z',
      });
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanA,
        wabaId: w.wabaA,
        language: 'ar',
        status: 'APPROVED',
        createdAt: '2026-01-01T00:00:00Z',
      });
      const id = await target(client, w);

      expect(await otherActiveLanguage(db, id)).toBe('ar');
    });
  });
});

describeDb('TemplateNotifyService recipient membership (database)', () => {
  const rand = () => Math.random().toString(36).slice(2, 10);

  async function user(client: PoolClient): Promise<string> {
    const u = await client.query<{ id: string }>(
      `INSERT INTO users (email, name) VALUES ($1, 'U') RETURNING id`,
      [`u-${rand()}@example.com`],
    );
    return u.rows[0].id;
  }

  async function invite(
    client: PoolClient,
    workspaceId: string,
    userId: string,
    status: 'ACCEPTED' | 'REMOVED',
  ): Promise<void> {
    await client.query(
      `INSERT INTO workspace_invitations
         (workspace_id, email, user_id, role, status, token, expires_at)
       VALUES ($1, $2, $3, 'MEMBER', $4, $5, now() + interval '7 days')`,
      [workspaceId, `i-${rand()}@example.com`, userId, status, `tok-${rand()}`],
    );
  }

  /** Owner, a workspace, its channel and one REJECTED row by `submittedBy`. */
  async function setup(
    client: PoolClient,
    submittedBy: (ws: string) => Promise<string>,
  ) {
    const owner = await user(client);
    const w = await client.query<{ id: string }>(
      `INSERT INTO workspace (name, slug, owner_id) VALUES ('w', $1, $2) RETURNING id`,
      [`w-${rand()}`, owner],
    );
    const ws = w.rows[0].id;
    const c = await client.query<{ id: string }>(
      `INSERT INTO social_media_channels
         (workspace_id, platform, account_type, platform_account_id, account_name, access_token, connected_by_user_id)
       VALUES ($1, 'whatsapp', 'business', $2, $2, 'x', $3) RETURNING id`,
      [ws, `wa-${rand()}`, owner],
    );
    const sub = await submittedBy(ws);
    const r = await client.query<{ id: string }>(
      `INSERT INTO whatsapp_message_templates
         (workspace_id, channel_id, waba_id, meta_template_id, name, language,
          category, status, submitted_by_user_id)
       VALUES ($1, $2, $3, $4, 'weekend_box', 'en_US', 'UTILITY', 'REJECTED', $5)
       RETURNING id`,
      [ws, c.rows[0].id, `waba-${rand()}`, `meta-${rand()}`, sub],
    );
    return { owner, sub, id: r.rows[0].id };
  }

  async function recipientOf(db: DbType, id: string): Promise<string> {
    const emitter = {
      whatsappTemplateUpdate: jest.fn().mockResolvedValue({ id: 'n1' }),
    };
    const service = new TemplateNotifyService(
      db,
      emitter as unknown as NotificationEmitterService,
    );
    const [row] = await db
      .select()
      .from(whatsappMessageTemplates)
      .where(eq(whatsappMessageTemplates.id, id));
    await service.notify(row, 'REJECTED');
    expect(emitter.whatsappTemplateUpdate).toHaveBeenCalledTimes(1);
    const args = emitter.whatsappTemplateUpdate.mock.calls[0] as unknown[];
    return args[0] as string;
  }

  it('an ACCEPTED member who submitted is told', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const s = await setup(client, async (ws) => {
        const u = await user(client);
        await invite(client, ws, u, 'ACCEPTED');
        return u;
      });
      expect(await recipientOf(db, s.id)).toBe(s.sub);
    });
  });

  it('a REMOVED member is skipped for the owner (status filter)', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const s = await setup(client, async (ws) => {
        const u = await user(client);
        await invite(client, ws, u, 'REMOVED');
        return u;
      });
      expect(await recipientOf(db, s.id)).toBe(s.owner);
    });
  });

  it('membership of another workspace does not count (workspace scoping)', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const s = await setup(client, async () => {
        const u = await user(client);
        const other = await client.query<{ id: string }>(
          `INSERT INTO workspace (name, slug, owner_id) VALUES ('o', $1, $2) RETURNING id`,
          [`o-${rand()}`, u],
        );
        const stranger = await user(client);
        await invite(client, other.rows[0].id, stranger, 'ACCEPTED');
        return stranger;
      });
      expect(await recipientOf(db, s.id)).toBe(s.owner);
    });
  });
});
