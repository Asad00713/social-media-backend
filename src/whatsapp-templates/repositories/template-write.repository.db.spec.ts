import type { PoolClient } from 'pg';
import { describeDb, withRollbackDb } from '../../planner/testing/rollback-db';
import type { TemplateSpec } from '../types/template-spec.types';
import {
  TemplateWriteRepository,
  type SubmitError,
} from './template-write.repository';

/**
 * Submit's row writes against a real, LOCAL Postgres (PLANNER_DB_TESTS=1,
 * --runInBand). The harness refuses any non-local DATABASE_URL; every case
 * runs in a transaction that is rolled back. Nothing here calls Meta.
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
  body: { text: 'Fresh beans every Saturday. Reply STOP to opt out.' },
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
  ws: string;
  chan: number;
  waba: string;
}

async function world(client: PoolClient): Promise<World> {
  const u = await client.query<{ id: string }>(
    `INSERT INTO users (email, name) VALUES ($1, 'Asad') RETURNING id`,
    [`u-${rand()}@example.com`],
  );
  const userId = u.rows[0].id;
  const w = await client.query<{ id: string }>(
    `INSERT INTO workspace (name, slug, owner_id) VALUES ('w', $1, $2) RETURNING id`,
    [`w-${rand()}`, userId],
  );
  const c = await client.query<{ id: string }>(
    `INSERT INTO social_media_channels
       (workspace_id, platform, account_type, platform_account_id, account_name, access_token, connected_by_user_id)
     VALUES ($1, 'whatsapp', 'business', $2, $2, 'x', $3) RETURNING id`,
    [w.rows[0].id, `wa-${rand()}`, userId],
  );
  return {
    userId,
    ws: w.rows[0].id,
    chan: Number(c.rows[0].id),
    waba: `waba-${rand()}`,
  };
}

async function insertRow(
  client: PoolClient,
  w: World,
  o: {
    status?: string;
    draftVersion?: number;
    metaTemplateId?: string | null;
  } = {},
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `INSERT INTO whatsapp_message_templates
       (workspace_id, channel_id, waba_id, meta_template_id, name, language,
        category, status, spec, draft_version)
     VALUES ($1, $2, $3, $4, 'weekend_box', 'en_US', 'MARKETING', $5, $6, $7)
     RETURNING id`,
    [
      w.ws,
      w.chan,
      w.waba,
      o.metaTemplateId ?? null,
      o.status ?? 'DRAFT',
      JSON.stringify(SPEC),
      o.draftVersion ?? 3,
    ],
  );
  return r.rows[0].id;
}

async function rowOf(client: PoolClient, id: string) {
  const r = await client.query<Record<string, any>>(
    `SELECT status, submitted_by_user_id, submitted_at, requested_category,
            language, meta_template_id, last_submit_error, first_approved_at,
            meta_updated_at, components, category
       FROM whatsapp_message_templates WHERE id = $1`,
    [id],
  );
  return r.rows[0];
}

const SUBMITTED_AT = new Date('2026-12-15T10:00:00.000Z');

const claimInput = (w: World, id: string, draftVersion = 3) => ({
  id,
  workspaceId: w.ws,
  draftVersion,
  userId: w.userId,
  channelId: w.chan,
  requestedCategory: 'MARKETING',
  language: 'en_US',
  submittedAt: SUBMITTED_AT,
});

const repo = new TemplateWriteRepository();

describeDb('TemplateWriteRepository (database)', () => {
  it('claims a v3 draft once: SUBMITTING with submitted_at in the same write; the second claim is not_a_draft', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await insertRow(client, w);

      await expect(repo.claimForSubmit(db, claimInput(w, id))).resolves.toBe(
        'claimed',
      );
      const row = await rowOf(client, id);
      expect(row.status).toBe('SUBMITTING');
      expect(row.submitted_by_user_id).toBe(w.userId);
      expect(new Date(row.submitted_at).toISOString()).toBe(
        SUBMITTED_AT.toISOString(),
      );
      expect(row.requested_category).toBe('MARKETING');

      await expect(repo.claimForSubmit(db, claimInput(w, id))).resolves.toBe(
        'not_a_draft',
      );
    });
  });

  it('a stale version is version_mismatch and the row stays DRAFT', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await insertRow(client, w);

      await expect(repo.claimForSubmit(db, claimInput(w, id, 2))).resolves.toBe(
        'version_mismatch',
      );
      expect((await rowOf(client, id)).status).toBe('DRAFT');
    });
  });

  it('an APPROVED row with the same (workspace, WABA, name, language) → name_taken; the draft stays DRAFT and the transaction lives on', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      await insertRow(client, w, {
        status: 'APPROVED',
        metaTemplateId: '546151681022936',
      });
      const id = await insertRow(client, w);

      await expect(repo.claimForSubmit(db, claimInput(w, id))).resolves.toBe(
        'name_taken',
      );
      // The failed UPDATE rolled back to its savepoint: this read still works.
      expect((await rowOf(client, id)).status).toBe('DRAFT');
    });
  });

  it('revertToDraft puts a SUBMITTING row back with last_submit_error as given', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await insertRow(client, w);
      await repo.claimForSubmit(db, claimInput(w, id));

      const error: SubmitError = {
        code: 'NAME_TAKEN',
        message: 'weekend_box already exists. Add a language to it instead.',
        metaCode: 100,
        metaSubcode: 2388024,
        at: '2026-12-15T10:00:05.000Z',
      };
      await repo.revertToDraft(db, id, error);

      const row = await rowOf(client, id);
      expect(row.status).toBe('DRAFT');
      expect(row.last_submit_error).toEqual(error);
    });
  });

  it('revertToDraft never moves back a row Meta already holds', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await insertRow(client, w, {
        status: 'PENDING',
        metaTemplateId: '546151681022936',
      });
      await repo.revertToDraft(db, id, {
        code: 'META_UNAVAILABLE',
        message: 'x',
        metaCode: null,
        metaSubcode: null,
        at: '2026-12-15T10:00:05.000Z',
      });
      expect((await rowOf(client, id)).status).toBe('PENDING');
    });
  });

  const submitted = (status: string) => ({
    metaTemplateId: '546151681022936',
    status,
    category: 'UTILITY',
    parameterFormat: 'POSITIONAL' as const,
    ttlSeconds: null,
    spec: SPEC,
    templateType: 'DEFAULT' as const,
  });

  it('storeSubmitted writes Meta’s answer, clears last_submit_error, stamps meta_updated_at; APPROVED sets first_approved_at', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const pending = await insertRow(client, w);
      await repo.claimForSubmit(db, claimInput(w, pending));
      await client.query(
        `UPDATE whatsapp_message_templates SET last_submit_error = '{"code":"X"}' WHERE id = $1`,
        [pending],
      );

      await expect(
        repo.storeSubmitted(db, pending, submitted('PENDING')),
      ).resolves.toBe('stored');
      const p = await rowOf(client, pending);
      expect(p).toMatchObject({
        status: 'PENDING',
        meta_template_id: '546151681022936',
        category: 'UTILITY',
        last_submit_error: null,
        first_approved_at: null,
        // Never our create body: the sync writes Meta's components.
        components: [],
      });
      expect(p.meta_updated_at).not.toBeNull();

      const w2 = await world(client);
      const approved = await insertRow(client, w2);
      await repo.claimForSubmit(db, claimInput(w2, approved));
      await repo.storeSubmitted(db, approved, {
        ...submitted('APPROVED'),
        metaTemplateId: '546151681022937',
      });
      const a = await rowOf(client, approved);
      expect(a.status).toBe('APPROVED');
      expect(a.first_approved_at).not.toBeNull();
    });
  });

  it('storeSubmitted accepts a row a sync adopted first and leaves its status', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await insertRow(client, w);
      await repo.claimForSubmit(db, claimInput(w, id));
      // What a sync's adoption writes.
      await client.query(
        `UPDATE whatsapp_message_templates
            SET status = 'APPROVED', meta_template_id = '546151681022936'
          WHERE id = $1`,
        [id],
      );

      await expect(
        repo.storeSubmitted(db, id, submitted('PENDING')),
      ).resolves.toBe('adopted');
      expect((await rowOf(client, id)).status).toBe('APPROVED');
    });
  });

  it('storeEdited writes the spec, the editor, the status move and meta_updated_at; clears last_submit_error; leaves components and an unsent TTL', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await insertRow(client, w, {
        status: 'PAUSED',
        metaTemplateId: '546151681022936',
      });
      await client.query(
        `UPDATE whatsapp_message_templates
            SET last_submit_error = '{"code":"X"}', ttl_seconds = 900,
                components = '[{"type":"BODY","text":"old"}]',
                pause_reason = 'FIRST_PAUSE'
          WHERE id = $1`,
        [id],
      );
      const at = new Date('2026-12-15T10:00:00.000Z');
      const edited = {
        ...SPEC,
        body: { text: 'Fresh beans every Sunday. Reply STOP to opt out.' },
      };

      await expect(
        repo.storeEdited(db, id, {
          spec: edited,
          parameterFormat: 'POSITIONAL',
          templateType: 'DEFAULT',
          userId: w.userId,
          at,
          statusPatch: { status: 'PENDING', pauseReason: null },
        }),
      ).resolves.toBe(true);

      const r = await client.query<Record<string, any>>(
        `SELECT status, spec, components, ttl_seconds, last_edited_at,
                last_edited_by_user_id, last_submit_error, meta_updated_at,
                pause_reason
           FROM whatsapp_message_templates WHERE id = $1`,
        [id],
      );
      const row = r.rows[0];
      expect(row).toMatchObject({
        status: 'PENDING',
        spec: edited,
        // Never our edit body: the sync writes Meta's components.
        components: [{ type: 'BODY', text: 'old' }],
        ttl_seconds: 900,
        last_edited_by_user_id: w.userId,
        last_submit_error: null,
        pause_reason: null,
      });
      expect(new Date(row.last_edited_at).toISOString()).toBe(at.toISOString());
      expect(new Date(row.meta_updated_at).toISOString()).toBe(
        at.toISOString(),
      );
    });
  });

  it('storeEdited without a status patch keeps the status; setLastSubmitError changes only that column', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await insertRow(client, w, {
        status: 'APPROVED',
        metaTemplateId: '546151681022936',
      });
      await repo.storeEdited(db, id, {
        spec: SPEC,
        parameterFormat: 'POSITIONAL',
        templateType: 'DEFAULT',
        ttlSeconds: 600,
        userId: w.userId,
        at: new Date(),
        statusPatch: null,
      });
      expect((await rowOf(client, id)).status).toBe('APPROVED');

      const error: SubmitError = {
        code: 'META_REJECTED_REQUEST',
        message: 'Meta didn’t accept this template: Too many variables.',
        metaCode: 100,
        metaSubcode: null,
        at: '2026-12-15T10:00:05.000Z',
      };
      await repo.setLastSubmitError(db, id, error);
      const row = await rowOf(client, id);
      expect(row.status).toBe('APPROVED');
      expect(row.last_submit_error).toEqual(error);
    });
  });

  it('storeSubmitted on a row that is neither ours nor SUBMITTING is gone', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await insertRow(client, w);
      await expect(
        repo.storeSubmitted(db, id, submitted('PENDING')),
      ).resolves.toBe('gone');
      expect((await rowOf(client, id)).status).toBe('DRAFT');
    });
  });
});
