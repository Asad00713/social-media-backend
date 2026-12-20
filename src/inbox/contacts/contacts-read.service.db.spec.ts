import { HttpException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { ChannelService } from '../../channels/services/channel.service';
import {
  describeInboxDb,
  seedChannel,
  seedWorkspace,
  withInboxDb,
} from '../testing/inbox-db';
import { ContactsReadService } from './contacts-read.service';
import type { KnownPeopleSyncService } from './known-people-sync.service';

const MIGRATIONS = [
  '0113_whatsapp_contacts.sql',
  '0114_whatsapp_contact_consents.sql',
  '0116_contacts.sql',
  '0117_contact_suppressions.sql',
];

const asType = <T>(impl: object): T => impl as unknown as T;

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

interface SeedContact {
  n: number;
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  tags?: string[];
  source?: string;
}

async function seed(
  client: PoolClient,
  workspaceId: string,
  c: SeedContact,
): Promise<string> {
  const id = uuid(c.n);
  await client.query(
    `INSERT INTO contacts (id, workspace_id, name, phone_e164, email, tags, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      workspaceId,
      c.name ?? null,
      c.phone ?? null,
      c.email ?? (c.phone ? null : `c${c.n}@example.test`),
      c.tags ?? [],
      c.source ?? 'manual',
    ],
  );
  return id;
}

/** A read service whose WhatsApp channels are the given ones (id, own number). */
function build(
  db: Parameters<Parameters<typeof withInboxDb>[0]>[0],
  channels: Array<{ id: number; displayPhoneNumber?: string }> = [],
) {
  const getWorkspaceChannels = jest.fn().mockResolvedValue(
    channels.map((c) => ({
      id: c.id,
      metadata: { displayPhoneNumber: c.displayPhoneNumber },
    })),
  );
  const syncIfDue = jest.fn().mockResolvedValue(undefined);
  const svc = new ContactsReadService(
    db,
    asType<ChannelService>({ getWorkspaceChannels }),
    asType<KnownPeopleSyncService>({ syncIfDue }),
  );
  return { svc, getWorkspaceChannels, syncIfDue };
}

async function walk(
  svc: ContactsReadService,
  ws: string,
  limit: number,
  extra: { q?: string; tag?: string[] } = {},
): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 50; guard++) {
    const page = await svc.list(ws, { ...extra, limit, cursor });
    ids.push(...page.items.map((i) => i.id));
    if (page.nextCursor === null) return ids;
    cursor = page.nextCursor;
  }
  throw new Error('the cursor never ended');
}

// A thread key is unique per workspace, so each chat gets its own middle segment.
let chatSeq = 100;

async function seedChat(
  client: PoolClient,
  p: {
    workspaceId: string;
    channelId: number;
    digits: string;
    snippet?: string | null;
    at: string;
    archived?: boolean;
    group?: boolean;
    platform?: string;
  },
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `INSERT INTO inbox_conversations
       (workspace_id, channel_id, platform, kind, thread_key, participant_name,
        last_snippet, last_message_at, archived_at, is_group)
     VALUES ($1, $2, $3, 'dm', $4, 'Someone', $5, $6,
             CASE WHEN $7::boolean THEN now() END, $8)
     RETURNING id`,
    [
      p.workspaceId,
      p.channelId,
      p.platform ?? 'whatsapp',
      `${p.channelId}:${++chatSeq}:${p.digits}`,
      p.snippet ?? null,
      p.at,
      p.archived ?? false,
      p.group ?? false,
    ],
  );
  return r.rows[0].id;
}

async function consent(
  client: PoolClient,
  channelId: number,
  digits: string,
  source = 'dialog',
  at = '2026-12-01T10:00:00.000Z',
): Promise<void> {
  await client.query(
    `INSERT INTO whatsapp_contact_consents (channel_id, contact_key, consented_at, source)
     VALUES ($1, $2, $3, $4)`,
    [channelId, digits, at, source],
  );
}

describeInboxDb('ContactsReadService (real Postgres)', () => {
  it('orders by name case-insensitively, unnamed last, then id, with no duplicate or gap across a page boundary', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      // Anna and anna share the key "anna": the id breaks the tie.
      const anna = await seed(client, workspaceId, { n: 2, name: 'Anna' });
      const annaLower = await seed(client, workspaceId, { n: 3, name: 'anna' });
      const bob = await seed(client, workspaceId, { n: 1, name: 'bob' });
      const carl = await seed(client, workspaceId, { n: 4, name: 'Carl' });
      const nullA = await seed(client, workspaceId, { n: 5, name: null });
      const nullB = await seed(client, workspaceId, { n: 6, name: null });
      const { svc } = build(db);

      const expected = [anna, annaLower, bob, carl, nullA, nullB];
      for (const limit of [1, 2, 3, 5, 6, 50]) {
        expect(await walk(svc, workspaceId, limit)).toEqual(expected);
      }
    }, MIGRATIONS));

  it('a list page reports total on the first page only, plus next cursor and the default limit', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      for (let n = 1; n <= 3; n++) {
        await seed(client, workspaceId, { n, name: `P${n}` });
      }
      const { svc, syncIfDue } = build(db);

      const first = await svc.list(workspaceId, { limit: 2 });
      expect(first.items).toHaveLength(2);
      expect(first.total).toBe(3);
      expect(first.nextCursor).not.toBeNull();
      expect(syncIfDue).toHaveBeenCalledWith(workspaceId);

      const second = await svc.list(workspaceId, {
        limit: 2,
        cursor: first.nextCursor as string,
      });
      expect(second.items).toHaveLength(1);
      expect(second.total).toBeNull();
      expect(second.nextCursor).toBeNull();

      const all = await svc.list(workspaceId, {});
      expect(all.items).toHaveLength(3);
      expect(all.nextCursor).toBeNull();
    }, MIGRATIONS));

  it('a malformed cursor is a 400 and never reaches the database', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const { svc } = build(db);
      await expect(
        svc.list(workspaceId, { cursor: 'not a cursor' }),
      ).rejects.toMatchObject({ status: 400 });
    }, MIGRATIONS));

  it('search finds 0300… and +92 300… for +92300…, and name or email in any case', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const ali = await seed(client, workspaceId, {
        n: 1,
        name: 'Ali Khan',
        phone: '+923001234567',
        email: 'Ali@Example.com',
      });
      const sara = await seed(client, workspaceId, {
        n: 2,
        name: 'Sara',
        phone: '+14155550123',
      });
      const { svc } = build(db);
      const find = async (q: string) =>
        (await svc.list(workspaceId, { q })).items.map((i) => i.id);

      expect(await find('0300 1234567')).toEqual([ali]);
      expect(await find('+92 300 1234567')).toEqual([ali]);
      expect(await find('923001234567')).toEqual([ali]);
      expect(await find('ALI KH')).toEqual([ali]);
      expect(await find('example.COM')).toEqual([ali]);
      expect(await find('4155550123')).toEqual([sara]);
      expect(await find('nobody')).toEqual([]);
    }, MIGRATIONS));

  it('a blank q is no filter, and % and _ in q match themselves', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const a = await seed(client, workspaceId, { n: 1, name: '100% Legit' });
      const b = await seed(client, workspaceId, { n: 2, name: 'Plain_name' });
      const c = await seed(client, workspaceId, { n: 3, name: 'Plainxname' });
      const { svc } = build(db);
      const find = async (q: string | undefined) =>
        (await svc.list(workspaceId, { q })).items.map((i) => i.id);

      expect(await find(undefined)).toEqual([a, b, c]);
      expect(await find('')).toEqual([a, b, c]);
      expect(await find('   ')).toEqual([a, b, c]);
      expect(await find('100%')).toEqual([a]);
      expect(await find('n_n')).toEqual([b]);
    }, MIGRATIONS));

  it('a NUL in q or a tag is dropped, not a database error', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const a = await seed(client, workspaceId, {
        n: 1,
        name: 'Ali',
        tags: ['VIP'],
      });
      const { svc } = build(db);
      const page = await svc.list(workspaceId, {
        q: 'A\u0000li',
        tag: ['V\u0000IP'],
      });
      expect(page.items.map((i) => i.id)).toEqual([a]);
    }, MIGRATIONS));

  it('the tag filter is AND, exact, and survives quotes, commas and backslashes', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const both = await seed(client, workspaceId, {
        n: 1,
        name: 'Both',
        tags: ['VIP', 'Lead'],
      });
      await seed(client, workspaceId, { n: 2, name: 'OnlyVip', tags: ['VIP'] });
      await seed(client, workspaceId, {
        n: 3,
        name: 'OnlyLead',
        tags: ['Lead'],
      });
      await seed(client, workspaceId, { n: 4, name: 'None' });
      const odd = 'Q"uote, \\back';
      const oddId = await seed(client, workspaceId, {
        n: 5,
        name: 'Odd',
        tags: [odd],
      });
      const { svc } = build(db);
      const find = async (tag: string[]) =>
        (await svc.list(workspaceId, { tag })).items.map((i) => i.id);

      expect(await find(['VIP', 'Lead'])).toEqual([both]);
      expect(await find(['Lead', 'VIP'])).toEqual([both]);
      expect(await find(['vip'])).toEqual([]);
      expect(await find([odd])).toEqual([oddId]);
      expect(await walk(svc, workspaceId, 1, { tag: ['VIP'] })).toHaveLength(2);
    }, MIGRATIONS));

  it('total counts the filtered set, and defaultCountry is the lowest-id WhatsApp channel’s own country (null with none)', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      await seed(client, workspaceId, { n: 1, name: 'Ali', tags: ['VIP'] });
      await seed(client, workspaceId, { n: 2, name: 'Bo' });
      const none = build(db);
      expect((await none.svc.list(workspaceId, {})).defaultCountry).toBeNull();

      // Handed over highest id first: the lowest id still decides.
      const two = build(db, [
        { id: 9, displayPhoneNumber: '+1 415 555 0123' },
        { id: 4, displayPhoneNumber: '923001112222' },
      ]);
      const page = await two.svc.list(workspaceId, { tag: ['VIP'] });
      expect(page.defaultCountry).toBe('PK');
      expect(page.total).toBe(1);
      expect(two.getWorkspaceChannels).toHaveBeenCalledWith(workspaceId, {
        platform: 'whatsapp',
      });
    }, MIGRATIONS));

  it('tags lists the top 30 by count, then by tag', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const other = await seedWorkspace(client);
      for (let n = 1; n <= 35; n++) {
        await seed(client, workspaceId, {
          n,
          name: `P${n}`,
          tags: [`t${String(n).padStart(2, '0')}`],
        });
      }
      await seed(client, workspaceId, {
        n: 40,
        name: 'X',
        tags: ['t35', 't20'],
      });
      await seed(client, workspaceId, { n: 41, name: 'Y', tags: ['t35'] });
      await seed(client, other.workspaceId, {
        n: 42,
        name: 'Z',
        tags: ['t01', 't01x'],
      });

      const counts = new Map<string, number>();
      for (let n = 1; n <= 35; n++) {
        counts.set(`t${String(n).padStart(2, '0')}`, 1);
      }
      counts.set('t35', 3);
      counts.set('t20', 2);
      const expected = [...counts]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .slice(0, 30)
        .map(([tag, count]) => ({ tag, count }));

      const { svc } = build(db);
      const res = await svc.tags(workspaceId);
      expect(res.items).toHaveLength(30);
      expect(res.items).toEqual(expected);
      expect(res.items.slice(0, 2)).toEqual([
        { tag: 't35', count: 3 },
        { tag: 't20', count: 2 },
      ]);
    }, MIGRATIONS));

  it('get returns optIn per WhatsApp number: consent on one channel, none on the other; email-only gives []', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const a = await seedChannel(client, workspaceId, 'whatsapp');
      const b = await seedChannel(client, workspaceId, 'whatsapp');
      await consent(client, a, '923001234567', 'dialog');
      // A consent for another number must not leak in.
      await consent(client, b, '923009999999', 'import');
      const ali = await seed(client, workspaceId, {
        n: 1,
        name: 'Ali',
        phone: '+923001234567',
      });
      const mail = await seed(client, workspaceId, {
        n: 2,
        name: 'Mail',
        email: 'm@example.test',
      });
      const { svc } = build(db, [{ id: b }, { id: a }]);

      const detail = await svc.get(workspaceId, ali);
      expect(detail.optIn).toEqual([
        {
          channelId: a,
          consentedAt: '2026-12-01T10:00:00.000Z',
          source: 'dialog',
        },
        { channelId: b, consentedAt: null, source: null },
      ]);
      expect(detail.phone).toBe('+923001234567');
      expect((await svc.get(workspaceId, mail)).optIn).toEqual([]);
    }, MIGRATIONS));

  it('get of a missing contact, or one of another workspace, is 404 CONTACT_NOT_FOUND', () =>
    withInboxDb(async (db, client) => {
      const { workspaceId } = await seedWorkspace(client);
      const other = await seedWorkspace(client);
      const theirs = await seed(client, other.workspaceId, {
        n: 1,
        name: 'Theirs',
      });
      const { svc } = build(db);
      for (const id of [theirs, uuid(99)]) {
        const err = await svc.get(workspaceId, id).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(HttpException);
        expect((err as HttpException).getStatus()).toBe(404);
        expect(
          ((err as HttpException).getResponse() as { code: string }).code,
        ).toBe('CONTACT_NOT_FOUND');
      }
    }, MIGRATIONS));

  describe('list opt-in summary', () => {
    it('counts the workspace’s WhatsApp channels with a consent: {1,2}, {2,2}, email-only {0,2}', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const a = await seedChannel(client, workspaceId, 'whatsapp');
        const b = await seedChannel(client, workspaceId, 'whatsapp');
        await consent(client, a, '923001111111');
        await consent(client, a, '923002222222');
        await consent(client, b, '923002222222', 'import');
        const one = await seed(client, workspaceId, {
          n: 1,
          name: 'One',
          phone: '+923001111111',
        });
        const both = await seed(client, workspaceId, {
          n: 2,
          name: 'Two',
          phone: '+923002222222',
        });
        const mail = await seed(client, workspaceId, {
          n: 3,
          name: 'Three',
          email: 'm@example.test',
        });
        const { svc } = build(db, [{ id: a }, { id: b }]);

        const items = (await svc.list(workspaceId, {})).items;
        const optIn = Object.fromEntries(items.map((i) => [i.id, i.optIn]));
        expect(optIn[one]).toEqual({ agreed: 1, total: 2 });
        expect(optIn[both]).toEqual({ agreed: 2, total: 2 });
        expect(optIn[mail]).toEqual({ agreed: 0, total: 2 });
      }, MIGRATIONS));

    it('a consent on a channel of another workspace does not count', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const other = await seedWorkspace(client);
        const mine = await seedChannel(client, workspaceId, 'whatsapp');
        const theirs = await seedChannel(client, other.workspaceId, 'whatsapp');
        await consent(client, theirs, '923001111111');
        const c = await seed(client, workspaceId, {
          n: 1,
          name: 'One',
          phone: '+923001111111',
        });
        const { svc } = build(db, [{ id: mine }]);
        const [item] = (await svc.list(workspaceId, {})).items;
        expect(item.id).toBe(c);
        expect(item.optIn).toEqual({ agreed: 0, total: 1 });
      }, MIGRATIONS));

    it('with no WhatsApp channel it is {0,0}', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        await seed(client, workspaceId, {
          n: 1,
          name: 'One',
          phone: '+923001111111',
        });
        const { svc } = build(db);
        const [item] = (await svc.list(workspaceId, {})).items;
        expect(item.optIn).toEqual({ agreed: 0, total: 0 });
      }, MIGRATIONS));

    it('issues the same number of queries for a page of 1 as for a page of 5', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const a = await seedChannel(client, workspaceId, 'whatsapp');
        for (let n = 1; n <= 5; n++) {
          await seed(client, workspaceId, {
            n,
            name: `P${n}`,
            phone: `+92300111111${n}`,
          });
          await consent(client, a, `92300111111${n}`);
        }
        const { svc } = build(db, [{ id: a }]);
        const select = jest.spyOn(db, 'select');
        const execute = jest.spyOn(db, 'execute');
        const calls = () =>
          select.mock.calls.length + execute.mock.calls.length;

        const one = await svc.list(workspaceId, { limit: 1 });
        const afterOne = calls();
        const five = await svc.list(workspaceId, { limit: 5 });
        const afterFive = calls() - afterOne;

        expect(one.items).toHaveLength(1);
        expect(five.items).toHaveLength(5);
        expect(five.items.every((i) => i.optIn.agreed === 1)).toBe(true);
        expect(afterFive).toBe(afterOne);
      }, MIGRATIONS));
  });

  describe('detail chat', () => {
    it('is the latest live WhatsApp DM of the number: later wins; archived, group, other-platform, other-workspace chats are skipped', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const other = await seedWorkspace(client);
        const ch = await seedChannel(client, workspaceId, 'whatsapp');
        const otherCh = await seedChannel(
          client,
          other.workspaceId,
          'whatsapp',
        );
        const digits = '923001234567';
        const c = await seed(client, workspaceId, {
          n: 1,
          name: 'Ali',
          phone: `+${digits}`,
        });
        const { svc } = build(db, [{ id: ch }]);

        // Nothing yet.
        expect((await svc.get(workspaceId, c)).chat).toBeNull();

        const older = await seedChat(client, {
          workspaceId,
          channelId: ch,
          digits,
          snippet: 'older',
          at: '2026-12-01T10:00:00.000Z',
        });
        expect((await svc.get(workspaceId, c)).chat).toEqual({
          conversationId: older,
          lastMessageText: 'older',
          lastMessageAt: '2026-12-01T10:00:00.000Z',
        });

        const later = await seedChat(client, {
          workspaceId,
          channelId: ch,
          digits,
          snippet: null,
          at: '2026-12-02T10:00:00.000Z',
        });
        // Everything below is newer but must not count.
        await seedChat(client, {
          workspaceId,
          channelId: ch,
          digits,
          snippet: 'archived',
          at: '2026-12-09T10:00:00.000Z',
          archived: true,
        });
        await seedChat(client, {
          workspaceId,
          channelId: ch,
          digits,
          snippet: 'group',
          at: '2026-12-09T11:00:00.000Z',
          group: true,
        });
        await seedChat(client, {
          workspaceId,
          channelId: ch,
          digits,
          snippet: 'instagram',
          at: '2026-12-09T12:00:00.000Z',
          platform: 'instagram',
        });
        await seedChat(client, {
          workspaceId: other.workspaceId,
          channelId: otherCh,
          digits,
          snippet: 'other workspace',
          at: '2026-12-09T13:00:00.000Z',
        });
        // A number that merely ends with the digits is another person.
        await seedChat(client, {
          workspaceId,
          channelId: ch,
          digits: `1${digits}`,
          snippet: 'longer number',
          at: '2026-12-09T14:00:00.000Z',
        });

        expect((await svc.get(workspaceId, c)).chat).toEqual({
          conversationId: later,
          lastMessageText: null,
          lastMessageAt: '2026-12-02T10:00:00.000Z',
        });
      }, MIGRATIONS));

    it('an email-only contact has chat null', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        const mail = await seed(client, workspaceId, {
          n: 1,
          name: 'Mail',
          email: 'm@example.test',
        });
        const { svc } = build(db);
        const detail = await svc.get(workspaceId, mail);
        expect(detail.chat).toBeNull();
        expect(detail.optIn).toEqual([]);
      }, MIGRATIONS));
  });

  describe('exportCsv', () => {
    it('writes the header, tags joined with ", ", and a dated file name', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        await seed(client, workspaceId, {
          n: 2,
          name: 'Bo',
          email: 'bo@example.test',
        });
        const ali = await seed(client, workspaceId, {
          n: 1,
          name: 'Ali Khan',
          phone: '+923001234567',
          email: 'ali@example.test',
          tags: ['VIP', 'Lead'],
          source: 'csv',
        });
        const created = (
          await client.query<{ created_at: Date }>(
            `SELECT created_at FROM contacts WHERE id = $1`,
            [ali],
          )
        ).rows[0].created_at.toISOString();
        const { svc } = build(db);

        const out = await svc.exportCsv(workspaceId, {});
        expect(out.fileName).toMatch(/^contacts-\d{4}-\d{2}-\d{2}\.csv$/);
        expect(out.fileName).toBe(
          `contacts-${new Date().toISOString().slice(0, 10)}.csv`,
        );
        expect(out.body).toBe(
          '\uFEFFName,Phone,Email,Tags,Source,Created at\r\n' +
            `Ali Khan,+923001234567,ali@example.test,"VIP, Lead",csv,${created}\r\n` +
            `Bo,,bo@example.test,,manual,${(
              await client.query<{ created_at: Date }>(
                `SELECT created_at FROM contacts WHERE name = 'Bo'`,
              )
            ).rows[0].created_at.toISOString()}\r\n`,
        );
      }, MIGRATIONS));

    it('respects q and tag, covers more than one page, and defuses a formula name', () =>
      withInboxDb(async (db, client) => {
        const { workspaceId } = await seedWorkspace(client);
        for (let n = 1; n <= 120; n++) {
          await seed(client, workspaceId, {
            n,
            name: n === 7 ? '=SUM(A1)' : `Person ${String(n).padStart(3, '0')}`,
            tags: n % 2 === 0 ? ['Even'] : [],
          });
        }
        const { svc } = build(db);
        const lines = (body: string) =>
          body.replace('\uFEFF', '').split('\r\n').filter(Boolean);

        expect(lines((await svc.exportCsv(workspaceId, {})).body)).toHaveLength(
          121,
        );
        const even = await svc.exportCsv(workspaceId, { tag: ['Even'] });
        expect(lines(even.body)).toHaveLength(61);
        const q = await svc.exportCsv(workspaceId, { q: 'person 01' });
        expect(
          lines(q.body)
            .slice(1)
            .map((l) => l.split(',')[0]),
        ).toEqual([
          'Person 010',
          'Person 011',
          'Person 012',
          'Person 013',
          'Person 014',
          'Person 015',
          'Person 016',
          'Person 017',
          'Person 018',
          'Person 019',
        ]);
        const all = (await svc.exportCsv(workspaceId, {})).body;
        expect(all).toContain("'=SUM(A1)");
      }, MIGRATIONS));
  });
});
