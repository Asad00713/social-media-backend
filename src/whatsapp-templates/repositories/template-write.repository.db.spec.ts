import type { PoolClient } from 'pg';
import { describeDb, withRollbackDb } from '../../planner/testing/rollback-db';
import { TemplateGroupOpsService } from '../services/template-group-ops.service';
import { TemplateNamesService } from '../template-names.service';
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

const GONE_ID = '99999999-9999-4999-8999-999999999999';

const DAY_MS = 24 * 60 * 60 * 1000;

/** One language of `weekend_box`, as `scope=all` finds it. */
async function insertLanguage(
  client: PoolClient,
  w: World,
  o: {
    language: string;
    status: string;
    metaTemplateId: string | null;
    firstApprovedAt: Date | null;
  },
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `INSERT INTO whatsapp_message_templates
       (workspace_id, channel_id, waba_id, meta_template_id, name, language,
        category, status, spec, first_approved_at)
     VALUES ($1, $2, $3, $4, 'weekend_box', $5, 'MARKETING', $6, $7, $8)
     RETURNING id`,
    [
      w.ws,
      w.chan,
      w.waba,
      o.metaTemplateId,
      o.language,
      o.status,
      JSON.stringify(SPEC),
      o.firstApprovedAt,
    ],
  );
  return r.rows[0].id;
}

/**
 * The real delete over this database: Meta (a mock that accepts) and the
 * acting channel are the only stand-ins.
 */
function groupOpsOver(db: Parameters<typeof repo.findById>[0]) {
  const graph = { deleteTemplate: jest.fn().mockResolvedValue(undefined) };
  const service = new TemplateGroupOpsService(
    db as never,
    repo,
    {
      findRowInWorkspace: (_ws: string, id: string) => repo.findById(db, id),
    } as never,
    { deleteDraft: jest.fn() } as never,
    new TemplateNamesService(db as never, {} as never),
    {
      resolveActing: jest.fn().mockResolvedValue({
        channelId: 1,
        accessToken: 'tok',
        phoneNumberIds: [],
      }),
    } as never,
    graph as never,
    { record: jest.fn() } as never,
  );
  return { service, graph };
}

async function locksOf(client: PoolClient, waba: string) {
  const r = await client.query<{
    language: string;
    source: string;
    locked_until: Date;
  }>(
    `SELECT language, source, locked_until FROM whatsapp_template_name_locks
      WHERE waba_id = $1 AND name = 'weekend_box' ORDER BY language`,
    [waba],
  );
  return r.rows;
}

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
        repo.storeEdited(db, id, 'PAUSED', {
          spec: edited,
          parameterFormat: 'POSITIONAL',
          templateType: 'DEFAULT',
          userId: w.userId,
          at,
          statusPatch: { status: 'PENDING', pauseReason: null },
        }),
      ).resolves.toEqual({ outcome: 'stored' });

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
      await repo.storeEdited(db, id, 'APPROVED', {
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

  it('findGroupRows reads every language of the name in this workspace and WABA, drafts included', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const en = await insertLanguage(client, w, {
        language: 'en_US',
        status: 'APPROVED',
        metaTemplateId: '1',
        firstApprovedAt: new Date(),
      });
      const fr = await insertLanguage(client, w, {
        language: 'fr',
        status: 'DRAFT',
        metaTemplateId: null,
        firstApprovedAt: null,
      });
      // Another workspace with the same WABA and name is not this group.
      const other = await world(client);
      await insertLanguage(
        client,
        { ...other, waba: w.waba },
        {
          language: 'ar',
          status: 'PENDING',
          metaTemplateId: '2',
          firstApprovedAt: null,
        },
      );

      const rows = await repo.findGroupRows(db, w.ws, w.waba, 'weekend_box');
      expect(rows.map((r) => r.id).sort()).toEqual([en, fr].sort());

      await repo.deleteRows(db, [en]);
      const left = await repo.findGroupRows(db, w.ws, w.waba, 'weekend_box');
      expect(left.map((r) => r.id)).toEqual([fr]);
      // An empty list deletes nothing.
      await repo.deleteRows(db, []);
      expect(
        await repo.findGroupRows(db, w.ws, w.waba, 'weekend_box'),
      ).toHaveLength(1);
    });
  });

  it('scope=all removes APPROVED en_US, PENDING ar and DRAFT fr, and locks only en_US (deleted_here, ~30 days)', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const en = await insertLanguage(client, w, {
        language: 'en_US',
        status: 'APPROVED',
        metaTemplateId: '1',
        firstApprovedAt: new Date('2026-11-01T00:00:00.000Z'),
      });
      await insertLanguage(client, w, {
        language: 'ar',
        status: 'PENDING',
        metaTemplateId: '2',
        firstApprovedAt: null,
      });
      await insertLanguage(client, w, {
        language: 'fr',
        status: 'DRAFT',
        metaTemplateId: null,
        firstApprovedAt: null,
      });
      const { service, graph } = groupOpsOver(db);
      const before = Date.now();

      await service.delete(w.ws, en, 'all');

      // One delete per owned language, each by its own id.
      // (The rows share one created_at, so the call order is by random id.)
      expect(
        [...graph.deleteTemplate.mock.calls].sort((a, b) =>
          String(a[3]).localeCompare(String(b[3])),
        ),
      ).toEqual([
        ['tok', w.waba, 'weekend_box', '1'],
        ['tok', w.waba, 'weekend_box', '2'],
      ]);
      expect(await repo.findGroupRows(db, w.ws, w.waba, 'weekend_box')).toEqual(
        [],
      );
      const locks = await locksOf(client, w.waba);
      expect(locks).toHaveLength(1);
      expect(locks[0]).toMatchObject({
        language: 'en_US',
        source: 'deleted_here',
      });
      const until = new Date(locks[0].locked_until).getTime();
      expect(until).toBeGreaterThanOrEqual(before + 30 * DAY_MS - 1000);
      expect(until).toBeLessThanOrEqual(Date.now() + 30 * DAY_MS + 1000);
    });
  });

  it('a pre-existing later lock on the language is kept', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const en = await insertLanguage(client, w, {
        language: 'en_US',
        status: 'APPROVED',
        metaTemplateId: '1',
        firstApprovedAt: new Date('2026-11-01T00:00:00.000Z'),
      });
      const later = new Date(Date.now() + 60 * DAY_MS);
      await client.query(
        `INSERT INTO whatsapp_template_name_locks
           (waba_id, name, language, locked_until, source)
         VALUES ($1, 'weekend_box', 'en_US', $2, 'meta_refused')`,
        [w.waba, later],
      );
      const { service } = groupOpsOver(db);

      await service.delete(w.ws, en, 'all');

      const locks = await locksOf(client, w.waba);
      expect(locks).toHaveLength(1);
      expect(new Date(locks[0].locked_until).getTime()).toBe(later.getTime());
      expect(locks[0].source).toBe('meta_refused');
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

  it('storeEdited over a status a webhook moved meanwhile: the edit is stored, the webhook’s status and meta_updated_at stay', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await insertRow(client, w, {
        status: 'PENDING',
        metaTemplateId: '546151681022936',
      });
      const webhookAt = new Date('2026-12-15T10:00:01.000Z');
      await client.query(
        `UPDATE whatsapp_message_templates
            SET meta_updated_at = $2, last_submit_error = '{"code":"X"}'
          WHERE id = $1`,
        [id, webhookAt],
      );
      const edited = {
        ...SPEC,
        body: { text: 'Fresh beans every Sunday. Reply STOP to opt out.' },
      };

      // Read APPROVED before Meta; the plan would move it to PENDING again.
      await expect(
        repo.storeEdited(db, id, 'APPROVED', {
          spec: edited,
          parameterFormat: 'POSITIONAL',
          templateType: 'DEFAULT',
          userId: w.userId,
          at: new Date('2026-12-15T10:00:02.000Z'),
          statusPatch: { status: 'APPROVED' },
        }),
      ).resolves.toEqual({ outcome: 'status_moved', status: 'PENDING' });

      const r = await client.query<Record<string, any>>(
        `SELECT status, spec, last_edited_by_user_id, last_submit_error,
                meta_updated_at
           FROM whatsapp_message_templates WHERE id = $1`,
        [id],
      );
      expect(r.rows[0]).toMatchObject({
        status: 'PENDING',
        spec: edited,
        last_edited_by_user_id: w.userId,
        last_submit_error: null,
      });
      expect(new Date(r.rows[0].meta_updated_at).toISOString()).toBe(
        webhookAt.toISOString(),
      );
    });
  });

  it('storeEdited on a deleted row is gone and writes nothing', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await insertRow(client, w, {
        status: 'APPROVED',
        metaTemplateId: '546151681022936',
      });
      await repo.deleteRows(db, [id]);
      await expect(
        repo.storeEdited(db, id, 'APPROVED', {
          spec: SPEC,
          parameterFormat: 'POSITIONAL',
          templateType: 'DEFAULT',
          userId: w.userId,
          at: new Date(),
          statusPatch: null,
        }),
      ).resolves.toEqual({ outcome: 'gone' });
    });
  });

  it('storeLocalEdit writes the spec and the editor only: status, meta_updated_at and last_submit_error stay; a hidden row is not written', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await insertRow(client, w, {
        status: 'APPROVED',
        metaTemplateId: '546151681022936',
      });
      const metaAt = new Date('2026-12-01T00:00:00.000Z');
      await client.query(
        `UPDATE whatsapp_message_templates
            SET meta_updated_at = $2, last_submit_error = '{"code":"X"}'
          WHERE id = $1`,
        [id, metaAt],
      );
      const local = { ...SPEC, categoryHintDismissedFor: 'h:5f1c' };
      const at = new Date('2026-12-15T10:00:00.000Z');

      await expect(
        repo.storeLocalEdit(db, id, { spec: local, userId: w.userId, at }),
      ).resolves.toBe(true);

      const r = await client.query<Record<string, any>>(
        `SELECT status, spec, last_edited_at, last_edited_by_user_id,
                last_submit_error, meta_updated_at
           FROM whatsapp_message_templates WHERE id = $1`,
        [id],
      );
      expect(r.rows[0]).toMatchObject({
        status: 'APPROVED',
        spec: local,
        last_edited_by_user_id: w.userId,
        last_submit_error: { code: 'X' },
      });
      expect(new Date(r.rows[0].last_edited_at).toISOString()).toBe(
        at.toISOString(),
      );
      expect(new Date(r.rows[0].meta_updated_at).toISOString()).toBe(
        metaAt.toISOString(),
      );

      // Hidden meanwhile (a delete in flight, or done): not written.
      for (const hidden of ['PENDING_DELETION', 'DELETED']) {
        await client.query(
          `UPDATE whatsapp_message_templates SET status = $2 WHERE id = $1`,
          [id, hidden],
        );
        await expect(
          repo.storeLocalEdit(db, id, {
            spec: { ...SPEC, categoryHintDismissedFor: 'h:other' },
            userId: w.userId,
            at,
          }),
        ).resolves.toBe(false);
      }
      const kept = await client.query<Record<string, any>>(
        `SELECT spec FROM whatsapp_message_templates WHERE id = $1`,
        [id],
      );
      expect(kept.rows[0].spec).toEqual(local);

      await repo.deleteRows(db, [id]);
      await expect(
        repo.storeLocalEdit(db, id, { spec: local, userId: w.userId, at }),
      ).resolves.toBe(false);
    });
  });

  it('deleteDraftRows removes only rows still DRAFT: a draft a submit claimed meanwhile stays', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const draft = await insertLanguage(client, w, {
        language: 'fr',
        status: 'DRAFT',
        metaTemplateId: null,
        firstApprovedAt: null,
      });
      const claimed = await insertLanguage(client, w, {
        language: 'de',
        status: 'SUBMITTING',
        metaTemplateId: null,
        firstApprovedAt: null,
      });

      await expect(repo.deleteDraftRows(db, [draft, claimed])).resolves.toBe(1);
      const left = await repo.findGroupRows(db, w.ws, w.waba, 'weekend_box');
      expect(left.map((r) => r.id)).toEqual([claimed]);
      await expect(repo.deleteDraftRows(db, [])).resolves.toBe(0);
    });
  });

  it('scope=all leaves a DELETED language in place and never sends it to Meta', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const en = await insertLanguage(client, w, {
        language: 'en_US',
        status: 'APPROVED',
        metaTemplateId: '1',
        firstApprovedAt: new Date('2026-11-01T00:00:00.000Z'),
      });
      const deleted = await insertLanguage(client, w, {
        language: 'de',
        status: 'DELETED',
        metaTemplateId: '9',
        firstApprovedAt: new Date('2026-11-01T00:00:00.000Z'),
      });
      const { service, graph } = groupOpsOver(db);

      await service.delete(w.ws, en, 'all');

      expect(graph.deleteTemplate.mock.calls).toEqual([
        ['tok', w.waba, 'weekend_box', '1'],
      ]);
      const left = await repo.findGroupRows(db, w.ws, w.waba, 'weekend_box');
      expect(left.map((r) => r.id)).toEqual([deleted]);
    });
  });

  it('insertDraft stores a draft as given; draftNameExists sees drafts of this workspace and WABA only', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await repo.insertDraft(db, {
        workspaceId: w.ws,
        channelId: w.chan,
        wabaId: w.waba,
        metaTemplateId: null,
        name: 'weekend_box_copy',
        language: 'en_US',
        title: 'Weekend box copy',
        status: 'DRAFT',
        spec: SPEC,
        category: 'MARKETING',
        templateType: 'DEFAULT',
        parameterFormat: 'POSITIONAL',
        draftVersion: 0,
        createdByUserId: w.userId,
        lastEditedByUserId: w.userId,
        lastEditedAt: new Date(),
        origin: null,
        libraryTemplateName: null,
      });
      const row = await repo.findById(db, id);
      expect(row).toMatchObject({
        name: 'weekend_box_copy',
        status: 'DRAFT',
        draftVersion: 0,
        createdByUserId: w.userId,
        origin: null,
      });

      expect(
        await repo.draftNameExists(db, w.ws, w.waba, 'weekend_box_copy'),
      ).toBe(true);
      expect(
        await repo.draftNameExists(db, w.ws, w.waba, 'weekend_box_copy_2'),
      ).toBe(false);
      // Another WABA, or a Meta row with the name, is not a draft holding it.
      expect(
        await repo.draftNameExists(db, w.ws, 'waba-other', 'weekend_box_copy'),
      ).toBe(false);
      await insertRow(client, w, { status: 'APPROVED', metaTemplateId: '1' });
      expect(await repo.draftNameExists(db, w.ws, w.waba, 'weekend_box')).toBe(
        false,
      );
    });
  });

  // ------------------------------------------------------- library use

  const libraryClaim = (w: World, over: { name?: string } = {}) => ({
    workspaceId: w.ws,
    channelId: w.chan,
    wabaId: w.waba,
    name: over.name ?? 'account_ready',
    language: 'en_US',
    category: 'UTILITY' as const,
    templateType: 'DEFAULT' as const,
    libraryTemplateName: 'account_creation_confirmation',
    userId: w.userId,
    submittedAt: SUBMITTED_AT,
  });

  it('insertLibraryClaim: a SUBMITTING row with submitted_at, the library name, creator and submitter; a second use of the name is name_taken', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);

      const claim = await repo.insertLibraryClaim(db, libraryClaim(w));
      expect(claim).toEqual({ id: expect.any(String) });
      const id = (claim as { id: string }).id;

      const r = await client.query<Record<string, any>>(
        `SELECT status, workspace_id, channel_id, waba_id, name, language,
                category, requested_category, template_type, parameter_format,
                library_template_name, created_by_user_id, submitted_by_user_id,
                submitted_at, meta_template_id, spec, components
           FROM whatsapp_message_templates WHERE id = $1`,
        [id],
      );
      expect(r.rows[0]).toMatchObject({
        status: 'SUBMITTING',
        workspace_id: w.ws,
        waba_id: w.waba,
        name: 'account_ready',
        language: 'en_US',
        category: 'UTILITY',
        requested_category: 'UTILITY',
        template_type: 'DEFAULT',
        parameter_format: 'POSITIONAL',
        library_template_name: 'account_creation_confirmation',
        created_by_user_id: w.userId,
        submitted_by_user_id: w.userId,
        meta_template_id: null,
        spec: null,
        components: [],
      });
      expect(Number(r.rows[0].channel_id)).toBe(w.chan);
      expect(new Date(r.rows[0].submitted_at).toISOString()).toBe(
        SUBMITTED_AT.toISOString(),
      );

      // The unique (workspace, WABA, name, language) index holds the name.
      await expect(repo.insertLibraryClaim(db, libraryClaim(w))).resolves.toBe(
        'name_taken',
      );
      // A savepoint: the transaction is still usable after the violation.
      await expect(
        repo.insertLibraryClaim(db, libraryClaim(w, { name: 'other_name' })),
      ).resolves.toEqual({ id: expect.any(String) });
    });
  });

  it('storeSubmitted on a library claim writes Meta’s components and spec; APPROVED sets first_approved_at', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const { id } = (await repo.insertLibraryClaim(db, libraryClaim(w))) as {
        id: string;
      };
      const components = [{ type: 'BODY', text: 'Hi {{1}}' }];

      await expect(
        repo.storeSubmitted(db, id, {
          metaTemplateId: '784120339012',
          status: 'APPROVED',
          category: 'UTILITY',
          parameterFormat: 'POSITIONAL',
          ttlSeconds: null,
          spec: { ...SPEC, category: 'UTILITY' },
          templateType: 'DEFAULT',
          components: components as never,
        }),
      ).resolves.toBe('stored');

      const row = await rowOf(client, id);
      expect(row).toMatchObject({
        status: 'APPROVED',
        meta_template_id: '784120339012',
        components,
      });
      expect(row.first_approved_at).not.toBeNull();
    });
  });

  it('storeSubmitted on a library claim a webhook adopted first fills spec, components and type from the read-back; what the webhook stored stays', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const { id } = (await repo.insertLibraryClaim(db, libraryClaim(w))) as {
        id: string;
      };
      // What a webhook's adoption writes: its status and Meta's id.
      await client.query(
        `UPDATE whatsapp_message_templates
            SET status = 'APPROVED', meta_template_id = '784120339099',
                last_submit_error = '{"code":"X"}'::jsonb,
                first_approved_at = '2026-12-16T00:00:00Z'
          WHERE id = $1`,
        [id],
      );
      const components = [{ type: 'BODY', text: 'Hi {{1}}' }];

      await expect(
        repo.storeSubmitted(db, id, {
          metaTemplateId: '784120339099',
          status: 'PENDING',
          category: 'UTILITY',
          parameterFormat: 'NAMED',
          ttlSeconds: null,
          spec: { ...SPEC, category: 'UTILITY', type: 'CAROUSEL' },
          templateType: 'CAROUSEL',
          components: components as never,
        }),
      ).resolves.toBe('adopted');

      const r = await client.query<Record<string, any>>(
        `SELECT status, spec, components, template_type, parameter_format,
                last_submit_error
           FROM whatsapp_message_templates WHERE id = $1`,
        [id],
      );
      expect(r.rows[0]).toMatchObject({
        status: 'APPROVED',
        components,
        template_type: 'CAROUSEL',
        parameter_format: 'NAMED',
        last_submit_error: null,
      });
      expect(r.rows[0].spec).toMatchObject({
        category: 'UTILITY',
        type: 'CAROUSEL',
      });
    });
  });

  it('an adoption never overwrites a spec, components or type already stored', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await insertRow(client, w);
      await repo.claimForSubmit(db, claimInput(w, id));
      const stored = [{ type: 'BODY', text: 'Meta’s own' }];
      await client.query(
        `UPDATE whatsapp_message_templates
            SET status = 'APPROVED', meta_template_id = '784120339098',
                components = $2::jsonb, template_type = 'DEFAULT',
                parameter_format = 'POSITIONAL'
          WHERE id = $1`,
        [id, JSON.stringify(stored)],
      );

      await expect(
        repo.storeSubmitted(db, id, {
          ...submitted('PENDING'),
          metaTemplateId: '784120339098',
          parameterFormat: 'NAMED',
          templateType: 'CAROUSEL',
          spec: { ...SPEC, body: { text: 'Another body entirely here.' } },
          components: [{ type: 'BODY', text: 'Later' }] as never,
        }),
      ).resolves.toBe('adopted');

      const r = await client.query<Record<string, any>>(
        `SELECT spec, components, template_type, parameter_format
           FROM whatsapp_message_templates WHERE id = $1`,
        [id],
      );
      expect(r.rows[0].spec).toEqual(SPEC);
      expect(r.rows[0]).toMatchObject({
        components: stored,
        template_type: 'DEFAULT',
        parameter_format: 'POSITIONAL',
      });
    });
  });

  it('refreshClaim restarts submitted_at of an unanswered SUBMITTING row only', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const id = await insertRow(client, w);
      await repo.claimForSubmit(db, claimInput(w, id));
      const later = new Date(SUBMITTED_AT.getTime() + 9 * 60_000);

      await expect(repo.refreshClaim(db, id, later)).resolves.toBe(true);
      expect(
        new Date((await rowOf(client, id)).submitted_at).toISOString(),
      ).toBe(later.toISOString());

      // Reverted by a sync: answers false and writes nothing.
      await client.query(
        `UPDATE whatsapp_message_templates SET status = 'DRAFT' WHERE id = $1`,
        [id],
      );
      await expect(
        repo.refreshClaim(db, id, new Date(later.getTime() + 60_000)),
      ).resolves.toBe(false);
      expect(
        new Date((await rowOf(client, id)).submitted_at).toISOString(),
      ).toBe(later.toISOString());
      await expect(repo.refreshClaim(db, GONE_ID, later)).resolves.toBe(false);
    });
  });

  it('storeSubmitted with a null spec (Meta’s row not read back) stores no spec and keeps components empty when none given', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const { id } = (await repo.insertLibraryClaim(db, libraryClaim(w))) as {
        id: string;
      };

      await repo.storeSubmitted(db, id, {
        metaTemplateId: '784120339013',
        status: 'PENDING',
        category: 'UTILITY',
        parameterFormat: null,
        ttlSeconds: null,
        spec: null,
        templateType: 'DEFAULT',
        components: [],
      });

      const r = await client.query<Record<string, any>>(
        `SELECT status, spec, components, first_approved_at
           FROM whatsapp_message_templates WHERE id = $1`,
        [id],
      );
      expect(r.rows[0]).toEqual({
        status: 'PENDING',
        spec: null,
        components: [],
        first_approved_at: null,
      });
    });
  });

  it('deleteLibraryClaim removes only a claim still SUBMITTING without a Meta id', async () => {
    await withRollbackDb(MIGRATIONS, async (db, client) => {
      const w = await world(client);
      const { id: claimed } = (await repo.insertLibraryClaim(
        db,
        libraryClaim(w),
      )) as { id: string };
      const { id: adopted } = (await repo.insertLibraryClaim(
        db,
        libraryClaim(w, { name: 'adopted_one' }),
      )) as { id: string };
      // A sync adopted the second one meanwhile: it carries Meta's id.
      await client.query(
        `UPDATE whatsapp_message_templates
            SET meta_template_id = '784120339014', status = 'APPROVED'
          WHERE id = $1`,
        [adopted],
      );

      await repo.deleteLibraryClaim(db, claimed);
      await repo.deleteLibraryClaim(db, adopted);

      const r = await client.query<{ id: string }>(
        `SELECT id FROM whatsapp_message_templates WHERE id = ANY($1::uuid[])`,
        [[claimed, adopted]],
      );
      expect(r.rows.map((x) => x.id)).toEqual([adopted]);
    });
  });
});
