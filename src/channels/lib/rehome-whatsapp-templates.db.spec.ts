import type { PoolClient } from 'pg';
import { describeDb, withRollbackDb } from '../../planner/testing/rollback-db';
import { rehomeWhatsAppTemplates } from './rehome-whatsapp-templates';

/**
 * Hard-deleting a WABA's lowest channel must not cascade away the WABA's
 * template rows (drafts, history, attribution) while another number of the
 * same workspace+WABA remains. Real rows on a LOCAL Postgres
 * (PLANNER_DB_TESTS=1, --runInBand), always rolled back. Each case deletes
 * the channel exactly as ChannelService.deleteChannel does: re-home, then
 * DELETE, in one transaction.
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

describeDb('rehomeWhatsAppTemplates on channel delete (database)', () => {
  const rand = () => Math.random().toString(36).slice(2, 10);

  async function user(client: PoolClient): Promise<string> {
    const u = await client.query<{ id: string }>(
      `INSERT INTO users (email, name) VALUES ($1, 'Asad') RETURNING id`,
      [`u-${rand()}@example.com`],
    );
    return u.rows[0].id;
  }

  async function workspace(client: PoolClient, owner: string): Promise<string> {
    const w = await client.query<{ id: string }>(
      `INSERT INTO workspace (name, slug, owner_id) VALUES ('w', $1, $2) RETURNING id`,
      [`w-${rand()}`, owner],
    );
    return w.rows[0].id;
  }

  async function channel(
    client: PoolClient,
    c: {
      workspaceId: string;
      userId: string;
      wabaId: string;
      platform?: string;
    },
  ): Promise<number> {
    const r = await client.query<{ id: string }>(
      `INSERT INTO social_media_channels
         (workspace_id, platform, account_type, platform_account_id, account_name,
          access_token, connected_by_user_id, metadata)
       VALUES ($1, $2, 'business', $3, $3, 'x', $4, $5) RETURNING id`,
      [
        c.workspaceId,
        c.platform ?? 'whatsapp',
        `acc-${rand()}`,
        c.userId,
        JSON.stringify({ wabaId: c.wabaId }),
      ],
    );
    return Number(r.rows[0].id);
  }

  async function template(
    client: PoolClient,
    t: {
      workspaceId: string;
      channelId: number;
      wabaId: string;
      status?: string;
    },
  ): Promise<string> {
    const r = await client.query<{ id: string }>(
      `INSERT INTO whatsapp_message_templates
         (workspace_id, channel_id, waba_id, name, language, category, status)
       VALUES ($1, $2, $3, $4, 'en_US', 'UTILITY', $5) RETURNING id`,
      [
        t.workspaceId,
        t.channelId,
        t.wabaId,
        `tpl_${rand()}`,
        t.status ?? 'DRAFT',
      ],
    );
    const id = r.rows[0].id;
    await client.query(
      `INSERT INTO whatsapp_template_events (template_id, workspace_id, type)
       VALUES ($1, $2, 'CREATED')`,
      [id, t.workspaceId],
    );
    return id;
  }

  /** What deleteChannel runs inside its transaction. */
  async function deleteChannel(
    db: Parameters<typeof rehomeWhatsAppTemplates>[0],
    client: PoolClient,
    id: number,
  ): Promise<number> {
    const moved = await rehomeWhatsAppTemplates(db, id);
    await client.query(`DELETE FROM social_media_channels WHERE id = $1`, [id]);
    return moved;
  }

  async function homeOf(
    client: PoolClient,
    id: string,
  ): Promise<number | null> {
    const r = await client.query<{ channel_id: string }>(
      `SELECT channel_id FROM whatsapp_message_templates WHERE id = $1`,
      [id],
    );
    return r.rows.length ? Number(r.rows[0].channel_id) : null;
  }

  async function eventCount(client: PoolClient, id: string): Promise<number> {
    const r = await client.query<{ n: string }>(
      `SELECT count(*) AS n FROM whatsapp_template_events WHERE template_id = $1`,
      [id],
    );
    return Number(r.rows[0].n);
  }

  it('moves the rows to the lowest other number of the same workspace and WABA, history kept', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const u = await user(client);
      const ws = await workspace(client, u);
      const waba = `waba-${rand()}`;
      const lowest = await channel(client, {
        workspaceId: ws,
        userId: u,
        wabaId: waba,
      });
      const second = await channel(client, {
        workspaceId: ws,
        userId: u,
        wabaId: waba,
      });
      await channel(client, { workspaceId: ws, userId: u, wabaId: waba });
      const draft = await template(client, {
        workspaceId: ws,
        channelId: lowest,
        wabaId: waba,
      });
      const approved = await template(client, {
        workspaceId: ws,
        channelId: lowest,
        wabaId: waba,
        status: 'APPROVED',
      });

      expect(await deleteChannel(db, client, lowest)).toBe(2);
      expect(await homeOf(client, draft)).toBe(second);
      expect(await homeOf(client, approved)).toBe(second);
      expect(await eventCount(client, draft)).toBe(1);
      expect(await eventCount(client, approved)).toBe(1);
    });
  });

  it("the WABA's last number takes its rows with it (cascade)", async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const u = await user(client);
      const ws = await workspace(client, u);
      const waba = `waba-${rand()}`;
      const only = await channel(client, {
        workspaceId: ws,
        userId: u,
        wabaId: waba,
      });
      const id = await template(client, {
        workspaceId: ws,
        channelId: only,
        wabaId: waba,
      });

      expect(await deleteChannel(db, client, only)).toBe(0);
      expect(await homeOf(client, id)).toBeNull();
    });
  });

  it('a number of another WABA in the same workspace does not inherit (WABA scoping)', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const u = await user(client);
      const ws = await workspace(client, u);
      const waba = `waba-${rand()}`;
      const only = await channel(client, {
        workspaceId: ws,
        userId: u,
        wabaId: waba,
      });
      await channel(client, {
        workspaceId: ws,
        userId: u,
        wabaId: `other-${rand()}`,
      });
      const id = await template(client, {
        workspaceId: ws,
        channelId: only,
        wabaId: waba,
      });

      expect(await deleteChannel(db, client, only)).toBe(0);
      expect(await homeOf(client, id)).toBeNull();
    });
  });

  it('a number of the same WABA in another workspace does not inherit (workspace scoping)', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const u = await user(client);
      const ws = await workspace(client, u);
      const elsewhere = await workspace(client, u);
      const waba = `waba-${rand()}`;
      const only = await channel(client, {
        workspaceId: ws,
        userId: u,
        wabaId: waba,
      });
      await channel(client, {
        workspaceId: elsewhere,
        userId: u,
        wabaId: waba,
      });
      const id = await template(client, {
        workspaceId: ws,
        channelId: only,
        wabaId: waba,
      });

      expect(await deleteChannel(db, client, only)).toBe(0);
      expect(await homeOf(client, id)).toBeNull();
    });
  });

  it('a non-WhatsApp channel carrying the same wabaId does not inherit (platform scoping)', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const u = await user(client);
      const ws = await workspace(client, u);
      const waba = `waba-${rand()}`;
      const only = await channel(client, {
        workspaceId: ws,
        userId: u,
        wabaId: waba,
      });
      await channel(client, {
        workspaceId: ws,
        userId: u,
        wabaId: waba,
        platform: 'facebook',
      });
      const id = await template(client, {
        workspaceId: ws,
        channelId: only,
        wabaId: waba,
      });

      expect(await deleteChannel(db, client, only)).toBe(0);
      expect(await homeOf(client, id)).toBeNull();
    });
  });

  it("another channel's rows are left where they are", async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const u = await user(client);
      const ws = await workspace(client, u);
      const waba = `waba-${rand()}`;
      const lowest = await channel(client, {
        workspaceId: ws,
        userId: u,
        wabaId: waba,
      });
      const second = await channel(client, {
        workspaceId: ws,
        userId: u,
        wabaId: waba,
      });
      const third = await channel(client, {
        workspaceId: ws,
        userId: u,
        wabaId: waba,
      });
      const onThird = await template(client, {
        workspaceId: ws,
        channelId: third,
        wabaId: waba,
      });
      await template(client, {
        workspaceId: ws,
        channelId: lowest,
        wabaId: waba,
      });

      await deleteChannel(db, client, lowest);
      expect(await homeOf(client, onThird)).toBe(third);
      expect(second).toBeLessThan(third);
    });
  });
});
