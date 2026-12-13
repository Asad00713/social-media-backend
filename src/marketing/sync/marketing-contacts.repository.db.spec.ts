import type { PoolClient } from 'pg';
import { describeDb, withRollbackDb } from '../../planner/testing/rollback-db';
import { MarketingContactsRepository } from './marketing-contacts.repository';
import { buildPayload, decideSync, hashPayload } from './marketing-payload';

/**
 * The payload query and the reverse-sync update against a real Postgres,
 * inside a transaction that is always rolled back (PLANNER_DB_TESTS=1, local
 * database only). Nothing here talks to Sender.
 *
 * 0069 (email_suppressions) and 0092 (users.deleted_at) are applied too: the
 * local database may predate them.
 */
const MIGRATIONS = [
  '0069_email_suppressions.sql',
  '0092_user_account_settings.sql',
  '0106_marketing_sender_sync.sql',
];
const rand = () => Math.random().toString(36).slice(2, 10);

async function seedUser(
  client: PoolClient,
  over: { email?: string; name?: string | null; lastLogin?: string } = {},
): Promise<{ id: string; email: string }> {
  const email = over.email ?? `mk-${rand()}@example.com`;
  const r = await client.query<{ id: string }>(
    `INSERT INTO users (email, name, is_email_verified, country_code, created_at, last_login_at)
     VALUES ($1, $2, true, 'pk', '2026-03-04 23:30:00', $3) RETURNING id`,
    [
      email,
      over.name ?? 'Ada Lovelace',
      over.lastLogin ?? '2026-12-12 23:59:00',
    ],
  );
  return { id: r.rows[0].id, email };
}

describeDb('MarketingContactsRepository (db)', () => {
  it('builds one row per user with plan, workspace count and day-granular dates', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const repo = new MarketingContactsRepository(db);
      const u = await seedUser(client, {
        email: `  MK-${rand()}@Example.com `,
      });
      await client.query(
        `INSERT INTO plans (code, name, base_price_cents, channels_per_workspace, members_per_workspace, max_workspaces)
         VALUES ('PRO', 'Pro', 2900, 10, 5, 3) ON CONFLICT (code) DO NOTHING`,
      );
      await client.query(
        `INSERT INTO subscriptions (user_id, plan_code, status) VALUES ($1, 'PRO', 'active')`,
        [u.id],
      );
      for (const deleted of [false, false, true]) {
        await client.query(
          `INSERT INTO workspace (name, slug, owner_id, deleted_at) VALUES ('w', $1, $2, $3)`,
          [`w-${rand()}`, u.id, deleted ? new Date() : null],
        );
      }

      const [row] = await repo.loadRows(u.id);
      expect(row.email).toBe(u.email.trim().toLowerCase());
      expect(row.workspaceCount).toBe(2);
      expect(row.signupDate).toBe('2026-03-04');
      expect(row.lastLoginDate).toBe('2026-12-12');
      const p = buildPayload(row);
      expect(p.fields).toMatchObject({
        plan: 'pro',
        is_paid: 'yes',
        payment_status: 'active',
        workspace_count: 2,
        has_workspace: 'yes',
        country_code: 'PK',
      });
      expect(decideSync(row).kind).toBe('upsert');

      // Synced with that payload -> nothing to do; a second login the same
      // day changes nothing either.
      await repo.markSynced(u.id, {
        email: row.email!,
        hash: hashPayload(p),
        subscriberId: 'S1',
        clearResubscribe: false,
      });
      await client.query(
        `UPDATE users SET last_login_at = '2026-12-12 08:00:00' WHERE id = $1`,
        [u.id],
      );
      const [again] = await repo.loadRows(u.id);
      expect(decideSync(again)).toEqual({ kind: 'none' });
    });
  });

  it('a hard-deleted user still comes back through its contact', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const repo = new MarketingContactsRepository(db);
      const ghost = '22222222-2222-4222-8222-222222222222';
      await client.query(
        `INSERT INTO marketing_contacts (user_id, email, status) VALUES ($1, 'gone@example.com', 'synced')`,
        [ghost],
      );
      const [row] = await repo.loadRows(ghost);
      expect(row.userExists).toBe(false);
      expect(decideSync(row)).toEqual({
        kind: 'remove',
        email: 'gone@example.com',
      });
    });
  });

  it('a suppressed email is flagged', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const repo = new MarketingContactsRepository(db);
      const u = await seedUser(client);
      await client.query(
        `INSERT INTO email_suppressions (email, reason) VALUES ($1, 'bounced')`,
        [u.email],
      );
      const [row] = await repo.loadRows(u.id);
      expect(row.suppressed).toBe(true);
    });
  });

  it('reverse sync sets source sender, and never clears or overwrites an opt-out', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const repo = new MarketingContactsRepository(db);
      const a = await seedUser(client);
      const b = await seedUser(client);
      for (const u of [a, b]) {
        await client.query(
          `INSERT INTO marketing_contacts (user_id, email, status, last_synced_at)
           VALUES ($1, $2, 'synced', now() - interval '1 hour')`,
          [u.id, u.email],
        );
      }
      // b already opted out by their own hand, a week ago.
      await client.query(
        `UPDATE users SET marketing_opt_out_at = '2026-12-01T00:00:00Z', marketing_opt_out_source = 'user' WHERE id = $1`,
        [b.id],
      );

      const flipped = await repo.markOptedOutBySender(
        [a.email, b.email],
        new Date(Date.now() + 60_000),
      );
      expect(flipped).toEqual([{ userId: a.id, email: a.email }]);

      const rows = await client.query<{
        id: string;
        marketing_opt_out_source: string;
        at: string;
      }>(
        `SELECT id, marketing_opt_out_source, to_char(marketing_opt_out_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS at
           FROM users WHERE id = ANY($1::uuid[])`,
        [[a.id, b.id]],
      );
      const byId = new Map(rows.rows.map((r) => [r.id, r]));
      expect(byId.get(a.id)!.marketing_opt_out_source).toBe('sender');
      expect(byId.get(b.id)!.marketing_opt_out_source).toBe('user');
      expect(byId.get(b.id)!.at).toBe('2026-12-01');
    });
  });

  it('reverse sync skips a pending re-opt-in and a contact synced during the run', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const repo = new MarketingContactsRepository(db);
      const a = await seedUser(client);
      const b = await seedUser(client);
      await client.query(
        `INSERT INTO marketing_contacts (user_id, email, status, resubscribe_requested_at)
         VALUES ($1, $2, 'pending', now())`,
        [a.id, a.email],
      );
      await client.query(
        `INSERT INTO marketing_contacts (user_id, email, status, last_synced_at)
         VALUES ($1, $2, 'synced', now() + interval '1 minute')`,
        [b.id, b.email],
      );
      const flipped = await repo.markOptedOutBySender(
        [a.email, b.email],
        new Date(),
      );
      expect(flipped).toEqual([]);
    });
  });

  it('opt-in writes the durable re-opt-in flag; opt-out cancels it', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const repo = new MarketingContactsRepository(db);
      const u = await seedUser(client);
      expect(await repo.optIn(u.id)).toBe(false); // already subscribed
      expect(await repo.optOut(u.id)).toBe(true);
      expect(await repo.optOut(u.id)).toBe(false); // idempotent
      expect((await repo.getMarketingEmails(u.id))?.source).toBe('user');
      expect(await repo.optIn(u.id)).toBe(true);
      const [row] = await repo.loadRows(u.id);
      expect(row.optedOut).toBe(false);
      expect(row.resubscribeRequested).toBe(true);
      const a = decideSync(row);
      expect(a.kind === 'upsert' && a.reactivate).toBe(true);
      await repo.optOut(u.id);
      const [off] = await repo.loadRows(u.id);
      expect(off.resubscribeRequested).toBe(false);
    });
  });

  it('counts eligible, opted out and pending', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const repo = new MarketingContactsRepository(db);
      const before = await repo.counts();
      await seedUser(client);
      const out = await seedUser(client);
      await repo.optOut(out.id);
      const after = await repo.counts();
      expect(after.eligible - before.eligible).toBe(2);
      expect(after.optedOut - before.optedOut).toBe(1);
      expect(after.pending - before.pending).toBe(1);
    });
  });
});
