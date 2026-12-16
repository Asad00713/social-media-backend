import type { PoolClient } from 'pg';
import { describeDb, withRollbackDb } from '../planner/testing/rollback-db';
import {
  findMetaTemplateByName,
  findTemplateById,
} from './whatsapp-template-lookup';

/**
 * The inbox template lookup against a real, LOCAL Postgres
 * (PLANNER_DB_TESTS=1, --runInBand). Every case runs in a transaction that is
 * rolled back; the harness refuses non-local databases.
 */
const MIGRATIONS = [
  '0109_whatsapp_templates_lifecycle.sql',
  '0110_whatsapp_template_notification.sql',
];

const rand = () => Math.random().toString(36).slice(2, 10);
const NAME = 'order_update';

interface World {
  userId: string;
  wsA: string;
  wsB: string;
  /** The lowest channel of WABA_X in wsA: the one the synced rows live on. */
  chanLow: string;
  /** Another number on the same WABA: the sending channel in the inbox. */
  chanSending: string;
  chanB: string;
  wabaX: string;
  wabaY: string;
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
    chanLow: await channel(wsA),
    chanSending: await channel(wsA),
    chanB: await channel(wsB),
    wabaX: `waba-x-${rand()}`,
    wabaY: `waba-y-${rand()}`,
  };
}

async function template(
  client: PoolClient,
  t: {
    workspaceId: string;
    channelId: string;
    wabaId: string;
    status?: string;
    language?: string;
  },
): Promise<string> {
  const status = t.status ?? 'APPROVED';
  const r = await client.query<{ id: string }>(
    `INSERT INTO whatsapp_message_templates
       (workspace_id, channel_id, waba_id, meta_template_id, name, language, category, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'UTILITY', $7) RETURNING id`,
    [
      t.workspaceId,
      t.channelId,
      t.wabaId,
      status === 'DRAFT' ? null : `meta-${rand()}`,
      NAME,
      t.language ?? 'en_US',
      status,
    ],
  );
  return r.rows[0].id;
}

describeDb('findMetaTemplateByName (database)', () => {
  it('finds the WABA row stored on another number of the same WABA', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      // Synced on the lowest channel; the inbox sends from chanSending.
      const id = await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanLow,
        wabaId: w.wabaX,
      });
      const found = await findMetaTemplateByName(
        {
          workspaceId: w.wsA,
          wabaId: w.wabaX,
          name: NAME,
          language: 'en_US',
        },
        db,
      );
      expect(found?.id).toBe(id);
      expect(found?.channelId).not.toBe(Number(w.chanSending));
    });
  });

  it('never picks a DRAFT of the same name and language, with or without the real row beside it', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const args = {
        workspaceId: w.wsA,
        wabaId: w.wabaX,
        name: NAME,
        language: 'en_US',
      };
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanSending,
        wabaId: w.wabaX,
        status: 'DRAFT',
      });
      // Only the draft exists: nothing to send.
      expect(await findMetaTemplateByName(args, db)).toBeUndefined();
      const real = await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanLow,
        wabaId: w.wabaX,
      });
      expect((await findMetaTemplateByName(args, db))?.id).toBe(real);
    });
  });

  it('is scoped to the workspace: the same name and WABA in another workspace is not found', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      await template(client, {
        workspaceId: w.wsB,
        channelId: w.chanB,
        wabaId: w.wabaX,
      });
      expect(
        await findMetaTemplateByName(
          {
            workspaceId: w.wsA,
            wabaId: w.wabaX,
            name: NAME,
            language: 'en_US',
          },
          db,
        ),
      ).toBeUndefined();
    });
  });

  it('is scoped to the WABA: the same name under another WABA is not found', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanLow,
        wabaId: w.wabaY,
      });
      expect(
        await findMetaTemplateByName(
          {
            workspaceId: w.wsA,
            wabaId: w.wabaX,
            name: NAME,
            language: 'en_US',
          },
          db,
        ),
      ).toBeUndefined();
    });
  });

  it('picks the right row among a draft, another workspace, another WABA and the real one', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanSending,
        wabaId: w.wabaX,
        status: 'DRAFT',
      });
      await template(client, {
        workspaceId: w.wsB,
        channelId: w.chanB,
        wabaId: w.wabaX,
      });
      await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanLow,
        wabaId: w.wabaY,
      });
      const real = await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanLow,
        wabaId: w.wabaX,
      });
      const found = await findMetaTemplateByName(
        {
          workspaceId: w.wsA,
          wabaId: w.wabaX,
          name: NAME,
          language: 'en_US',
        },
        db,
      );
      expect(found?.id).toBe(real);
    });
  });

  it('matches a stored en_US row when the caller passes en-US, and not another language', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanLow,
        wabaId: w.wabaX,
      });
      const base = { workspaceId: w.wsA, wabaId: w.wabaX, name: NAME };
      expect(
        (await findMetaTemplateByName({ ...base, language: 'en-US' }, db))?.id,
      ).toBe(id);
      expect(
        await findMetaTemplateByName({ ...base, language: 'en_GB' }, db),
      ).toBeUndefined();
    });
  });
});

describeDb('findTemplateById (database)', () => {
  it('finds a row stored on another number of the same WABA', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanLow,
        wabaId: w.wabaX,
      });
      const found = await findTemplateById(
        { workspaceId: w.wsA, wabaId: w.wabaX, id },
        db,
      );
      expect(found?.id).toBe(id);
      expect(found?.channelId).not.toBe(Number(w.chanSending));
    });
  });

  it('does not find a row of another WABA', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanLow,
        wabaId: w.wabaY,
      });
      expect(
        await findTemplateById({ workspaceId: w.wsA, wabaId: w.wabaX, id }, db),
      ).toBeUndefined();
    });
  });

  it('does not find a row of another workspace', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await template(client, {
        workspaceId: w.wsB,
        channelId: w.chanB,
        wabaId: w.wabaX,
      });
      expect(
        await findTemplateById({ workspaceId: w.wsA, wabaId: w.wabaX, id }, db),
      ).toBeUndefined();
    });
  });

  it('returns a submitted row whatever its status; the caller decides if it can be sent', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanLow,
        wabaId: w.wabaX,
        status: 'REJECTED',
      });
      expect(
        (
          await findTemplateById(
            { workspaceId: w.wsA, wabaId: w.wabaX, id },
            db,
          )
        )?.status,
      ).toBe('REJECTED');
    });
  });

  it('does not find a draft (no Meta id): a draft id is a 404, never a 409', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await template(client, {
        workspaceId: w.wsA,
        channelId: w.chanLow,
        wabaId: w.wabaX,
        status: 'DRAFT',
      });
      expect(
        await findTemplateById({ workspaceId: w.wsA, wabaId: w.wabaX, id }, db),
      ).toBeUndefined();
    });
  });
});
