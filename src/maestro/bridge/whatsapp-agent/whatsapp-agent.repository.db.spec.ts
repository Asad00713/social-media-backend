import type { PoolClient } from 'pg';
import {
  describeDb,
  withRollbackDb,
} from '../../../planner/testing/rollback-db';
import { WhatsAppAgentRepository } from './whatsapp-agent.repository';

/**
 * The repository's SQL against a real local Postgres with 0107 applied:
 * conditional transitions, key wiping, the 64-bit offset. PLANNER_DB_TESTS=1.
 */
const FILE = '0107_maestro_whatsapp_agents.sql';
const rand = () => Math.random().toString(36).slice(2, 10);

async function seed(client: PoolClient) {
  const email = `u-${rand()}@example.com`;
  const u = await client.query<{ id: string }>(
    `INSERT INTO users (email, name) VALUES ($1, 'Asad') RETURNING id`,
    [email],
  );
  const userId = u.rows[0].id;
  const w = await client.query<{ id: string }>(
    `INSERT INTO workspace (name, slug, owner_id) VALUES ('w', $1, $2) RETURNING id`,
    [`w-${rand()}`, userId],
  );
  return { userId, workspaceId: w.rows[0].id, email };
}

async function rawRow(client: PoolClient, id: string) {
  const r = await client.query<{
    status: string;
    api_key_encrypted: string | null;
    key_fingerprint: string | null;
    poll_offset: string | null;
    creator_participant_id: string | null;
  }>(`SELECT * FROM maestro_whatsapp_agents WHERE id = $1`, [id]);
  return r.rows[0];
}

async function linkOf(client: PoolClient, linkId: string) {
  const r = await client.query<{
    status: string;
    external_id: string;
    channel: string;
  }>(
    `SELECT status, external_id, channel FROM maestro_channel_links WHERE id = $1`,
    [linkId],
  );
  return r.rows[0];
}

describeDb('WhatsAppAgentRepository (local Postgres)', () => {
  it('connect creates the link and an awaiting row; a reconnect replaces it', async () => {
    const out = await withRollbackDb([FILE], async (db, client) => {
      const repo = new WhatsAppAgentRepository(db);
      const { userId, workspaceId } = await seed(client);
      const first = await repo.connect({
        userId,
        workspaceId,
        apiKeyEncrypted: 'enc-1',
        keyFingerprint: `fp-${rand()}`,
      });
      const second = await repo.connect({
        userId,
        workspaceId,
        apiKeyEncrypted: 'enc-2',
        keyFingerprint: `fp-${rand()}`,
      });
      return {
        first,
        second,
        firstRow: await rawRow(client, first.id),
        firstLink: await linkOf(client, first.linkId),
        secondLink: await linkOf(client, second.linkId),
        live: await repo.findLiveByUser(userId),
      };
    });
    expect(out.first.status).toBe('awaiting_hello');
    expect(out.secondLink).toEqual({
      status: 'active',
      channel: 'whatsapp',
      external_id: `wa-agent:${out.second.id}`,
    });
    expect(out.firstRow.status).toBe('disconnected');
    expect(out.firstRow.api_key_encrypted).toBeNull();
    expect(out.firstRow.key_fingerprint).toBeNull();
    expect(out.firstLink.status).toBe('revoked');
    expect(out.live?.id).toBe(out.second.id);
  });

  it('disconnect wipes the key and fingerprint and revokes the link', async () => {
    const out = await withRollbackDb([FILE], async (db, client) => {
      const repo = new WhatsAppAgentRepository(db);
      const { userId, workspaceId } = await seed(client);
      const s = await repo.connect({
        userId,
        workspaceId,
        apiKeyEncrypted: 'enc',
        keyFingerprint: `fp-${rand()}`,
      });
      const n1 = await repo.disconnect(userId);
      const n2 = await repo.disconnect(userId);
      return {
        n1,
        n2,
        row: await rawRow(client, s.id),
        link: await linkOf(client, s.linkId),
        state: await repo.stateForUser(userId),
      };
    });
    expect([out.n1, out.n2]).toEqual([1, 0]);
    expect(out.row).toMatchObject({
      status: 'disconnected',
      api_key_encrypted: null,
      key_fingerprint: null,
    });
    expect(out.link.status).toBe('revoked');
    expect(out.state).toBeNull();
  });

  it('markBroken transitions once and wipes the key', async () => {
    const out = await withRollbackDb([FILE], async (db, client) => {
      const repo = new WhatsAppAgentRepository(db);
      const { userId, workspaceId } = await seed(client);
      const s = await repo.connect({
        userId,
        workspaceId,
        apiKeyEncrypted: 'enc',
        keyFingerprint: `fp-${rand()}`,
      });
      const a = await repo.markBroken(s.id, 100, 'rejected');
      const b = await repo.markBroken(s.id, 100, 'rejected');
      return {
        a,
        b,
        userId,
        row: await rawRow(client, s.id),
        listed: await repo.listPollable(),
      };
    });
    expect(out.a?.userId).toBe(out.userId);
    expect(out.b).toBeNull();
    expect(out.row).toMatchObject({
      status: 'broken',
      api_key_encrypted: null,
    });
    expect(out.listed.find((r) => r.userId === out.userId)).toBeUndefined();
  });

  it('stores an offset past 2^53 exactly and lists it back as a string', async () => {
    const big = (2n ** 62n + 3n).toString();
    const out = await withRollbackDb([FILE], async (db, client) => {
      const repo = new WhatsAppAgentRepository(db);
      const { userId, workspaceId, email } = await seed(client);
      const s = await repo.connect({
        userId,
        workspaceId,
        apiKeyEncrypted: 'enc',
        keyFingerprint: `fp-${rand()}`,
      });
      await repo.recordPoll(s.id, { nextOffset: big, agentId: '777' });
      await repo.recordPoll(s.id, { agentId: '888' }); // agent id is set once
      const listed = (await repo.listPollable()).find((r) => r.id === s.id);
      return { listed, email, raw: await rawRow(client, s.id) };
    });
    expect(out.raw.poll_offset).toBe(big);
    expect(out.listed).toMatchObject({
      pollOffset: big,
      email: out.email,
      agentId: '777',
      apiKeyEncrypted: 'enc',
    });
  });

  it('recordInbound: firstHello only once, participant id follows the latest from', async () => {
    const out = await withRollbackDb([FILE], async (db, client) => {
      const repo = new WhatsAppAgentRepository(db);
      const { userId, workspaceId } = await seed(client);
      const s = await repo.connect({
        userId,
        workspaceId,
        apiKeyEncrypted: 'enc',
        keyFingerprint: `fp-${rand()}`,
      });
      const a = await repo.recordInbound(s.id, {
        from: 'user:1',
        profileName: 'Asad',
      });
      const b = await repo.recordInbound(s.id, { from: 'user:2' });
      return {
        a,
        b,
        row: await rawRow(client, s.id),
        state: await repo.stateForUser(userId),
      };
    });
    expect(out.a.firstHello).toBe(true);
    expect(out.b.firstHello).toBe(false);
    expect(out.row.status).toBe('active');
    expect(out.row.creator_participant_id).toBe('user:2');
    expect(out.state?.profileName).toBe('Asad');
  });

  it('state never carries the key or its fingerprint', async () => {
    const out = await withRollbackDb([FILE], async (db, client) => {
      const repo = new WhatsAppAgentRepository(db);
      const { userId, workspaceId } = await seed(client);
      const s = await repo.connect({
        userId,
        workspaceId,
        apiKeyEncrypted: 'enc-secret',
        keyFingerprint: 'fp-secret',
      });
      return [...(await repo.statesForLinks([s.linkId])).values()];
    });
    expect(JSON.stringify(out)).not.toMatch(/secret/);
    expect(out[0]).not.toHaveProperty('apiKeyEncrypted');
    expect(out[0]).not.toHaveProperty('keyFingerprint');
  });
});
