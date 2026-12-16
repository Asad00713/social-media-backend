import type { PoolClient } from 'pg';
import {
  describeDb,
  withRollbackDb,
  type DbType,
} from '../planner/testing/rollback-db';
import type { TemplateEventsService } from './template-events.service';
import type { TemplateNamesService } from './template-names.service';
import type { TemplateNotifyService } from './template-notify.service';
import { TemplateWebhooksService } from './template-webhooks.service';

/**
 * Status-webhook adoption of a SUBMITTING row is per workspace: a workspace
 * of the WABA that has no row of the Meta id yet adopts its own row, and a
 * workspace that already holds the Meta id adopts nothing. Real rows on a
 * LOCAL Postgres (PLANNER_DB_TESTS=1, --runInBand), always rolled back.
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

describeDb('TemplateWebhooksService status adoption (database)', () => {
  const rand = () => Math.random().toString(36).slice(2, 10);

  async function workspaceWithChannel(
    client: PoolClient,
    wabaId: string,
  ): Promise<{ ws: string; channel: string }> {
    const u = await client.query<{ id: string }>(
      `INSERT INTO users (email, name) VALUES ($1, 'U') RETURNING id`,
      [`u-${rand()}@example.com`],
    );
    const w = await client.query<{ id: string }>(
      `INSERT INTO workspace (name, slug, owner_id) VALUES ('w', $1, $2) RETURNING id`,
      [`w-${rand()}`, u.rows[0].id],
    );
    const c = await client.query<{ id: string }>(
      `INSERT INTO social_media_channels
         (workspace_id, platform, account_type, platform_account_id, account_name,
          access_token, connected_by_user_id, metadata)
       VALUES ($1, 'whatsapp', 'business', $2, $2, 'x', $3, $4) RETURNING id`,
      [w.rows[0].id, `wa-${rand()}`, u.rows[0].id, JSON.stringify({ wabaId })],
    );
    return { ws: w.rows[0].id, channel: c.rows[0].id };
  }

  async function template(
    client: PoolClient,
    t: {
      ws: string;
      channel: string;
      wabaId: string;
      name: string;
      status: string;
      metaId: string | null;
    },
  ): Promise<string> {
    const r = await client.query<{ id: string }>(
      `INSERT INTO whatsapp_message_templates
         (workspace_id, channel_id, waba_id, meta_template_id, name, language,
          category, status)
       VALUES ($1, $2, $3, $4, $5, 'en_US', 'UTILITY', $6) RETURNING id`,
      [t.ws, t.channel, t.wabaId, t.metaId, t.name, t.status],
    );
    return r.rows[0].id;
  }

  async function read(
    client: PoolClient,
    id: string,
  ): Promise<{ meta: string | null; status: string }> {
    const r = await client.query<{
      meta_template_id: string | null;
      status: string;
    }>(
      `SELECT meta_template_id, status FROM whatsapp_message_templates WHERE id = $1`,
      [id],
    );
    return { meta: r.rows[0].meta_template_id, status: r.rows[0].status };
  }

  function service(db: DbType): TemplateWebhooksService {
    return new TemplateWebhooksService(
      db,
      { record: jest.fn() } as unknown as TemplateEventsService,
      { addLock: jest.fn() } as unknown as TemplateNamesService,
      { notify: jest.fn() } as unknown as TemplateNotifyService,
    );
  }

  it('a workspace without the Meta id adopts its own SUBMITTING row while another updates its known one', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const waba = `waba-${rand()}`;
      const metaId = `meta-${rand()}`;
      const a = await workspaceWithChannel(client, waba);
      const b = await workspaceWithChannel(client, waba);
      const known = await template(client, {
        ...a,
        wabaId: waba,
        name: 'weekend_box',
        status: 'PENDING',
        metaId,
      });
      const submitting = await template(client, {
        ...b,
        wabaId: waba,
        name: 'weekend_box',
        status: 'SUBMITTING',
        metaId: null,
      });

      await service(db).applyStatus([
        {
          wabaId: waba,
          metaTemplateId: metaId,
          name: 'weekend_box',
          language: 'en_US',
          status: 'APPROVED',
        },
      ]);

      expect(await read(client, known)).toEqual({
        meta: metaId,
        status: 'APPROVED',
      });
      expect(await read(client, submitting)).toEqual({
        meta: metaId,
        status: 'APPROVED',
      });
    });
  });

  it('a workspace that already holds the Meta id adopts no second row (own-workspace guard)', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const waba = `waba-${rand()}`;
      const metaId = `meta-${rand()}`;
      const a = await workspaceWithChannel(client, waba);
      // The known row is stored under an older name, so the unique index
      // lets a SUBMITTING row of the event's name sit beside it.
      await template(client, {
        ...a,
        wabaId: waba,
        name: 'weekend_box_old',
        status: 'PENDING',
        metaId,
      });
      const submitting = await template(client, {
        ...a,
        wabaId: waba,
        name: 'weekend_box',
        status: 'SUBMITTING',
        metaId: null,
      });

      await service(db).applyStatus([
        {
          wabaId: waba,
          metaTemplateId: metaId,
          name: 'weekend_box',
          language: 'en_US',
          status: 'APPROVED',
        },
      ]);

      expect(await read(client, submitting)).toEqual({
        meta: null,
        status: 'SUBMITTING',
      });
    });
  });
});
