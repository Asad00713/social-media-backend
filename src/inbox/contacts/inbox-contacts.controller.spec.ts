import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';

import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PlanFeatureGuard } from '../../billing/plan/plan-feature.guard';
import { REQUIRES_FEATURE } from '../../billing/plan/requires-feature.decorator';
import {
  WhatsAppLaunchGuard,
  whatsAppComingSoon,
} from '../../channels/whatsapp-launch';
import { REQUIRE_CAPABILITY } from '../../workspace-members/require-capability.decorator';
import { WorkspaceRoleGuard } from '../../workspace-members/workspace-role.guard';
import { WorkspaceRoleService } from '../../workspace-members/workspace-role.service';
import { ContactImportsService } from './contact-imports.service';
import { ContactsReadService } from './contacts-read.service';
import { ContactsService } from './contacts.service';
import { InboxContactsController } from './inbox-contacts.controller';
import { encodeContactsCursor } from './lib/contacts-cursor';

// Nothing here reaches the network (the services are mocks). Both fetches are
// stubbed anyway so a stray import that tries fails loudly.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
}));
const mockFetchCalls = { n: 0 };
const originalFetch = global.fetch;
beforeAll(() => {
  global.fetch = (() => {
    mockFetchCalls.n++;
    return Promise.reject(new Error('fetch is stubbed in this spec'));
  }) as never;
});
afterEach(() => {
  expect(mockUndiciCalls.n).toBe(0);
  expect(mockFetchCalls.n).toBe(0);
});
afterAll(() => {
  global.fetch = originalFetch;
});

const WS = '11111111-1111-4111-8111-111111111111';
const CID = '22222222-2222-4222-8222-222222222222';
const IMP = '33333333-3333-4333-8333-333333333333';
const BASE = `/inbox/workspaces/${WS}/contacts`;
const PHONE = '+923001234567';

describe('InboxContactsController', () => {
  let app: INestApplication<App>;
  const roles = { getRole: jest.fn(), isPlatformSuperAdmin: jest.fn() };
  const contacts = {
    create: jest.fn(),
    update: jest.fn(),
    remove: jest.fn(),
    bulkDelete: jest.fn(),
    bulkTags: jest.fn(),
  };
  const read = {
    list: jest.fn(),
    tags: jest.fn(),
    get: jest.fn(),
    exportCsv: jest.fn(),
  };
  const imports = {
    create: jest.fn(),
    addRows: jest.fn(),
    finish: jest.fn(),
    match: jest.fn(),
  };
  const allMocks = [contacts, read, imports];
  // The launch guard is overridden; this flag closes it for one case.
  const launch = { open: true };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [InboxContactsController],
      providers: [
        WorkspaceRoleGuard,
        { provide: WorkspaceRoleService, useValue: roles },
        { provide: ContactsService, useValue: contacts },
        { provide: ContactsReadService, useValue: read },
        { provide: ContactImportsService, useValue: imports },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: {
          switchToHttp: () => { getRequest: () => { user?: unknown } };
        }) => {
          ctx.switchToHttp().getRequest().user = {
            userId: 'user-1',
            email: 'tester@example.com',
          };
          return true;
        },
      })
      .overrideGuard(WhatsAppLaunchGuard)
      .useValue({
        canActivate: () => {
          if (!launch.open) throw whatsAppComingSoon();
          return true;
        },
      })
      .overrideGuard(PlanFeatureGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });
  afterAll(() => app.close());

  beforeEach(() => {
    jest.clearAllMocks();
    mockUndiciCalls.n = 0;
    mockFetchCalls.n = 0;
    launch.open = true;
    // ADMIN by default so validation cases reach the pipes; the roles block sets its own.
    roles.getRole.mockResolvedValue('ADMIN');
    roles.isPlatformSuperAdmin.mockResolvedValue(false);
    read.list.mockResolvedValue({
      items: [],
      nextCursor: null,
      total: 0,
      defaultCountry: null,
    });
    read.tags.mockResolvedValue({ items: [] });
    read.get.mockResolvedValue({ id: CID });
    read.exportCsv.mockResolvedValue({
      fileName: 'contacts-2026-12-19.csv',
      body: '\uFEFFName,Phone\r\n',
    });
    contacts.create.mockResolvedValue({ id: CID });
    contacts.update.mockResolvedValue({ id: CID });
    contacts.remove.mockResolvedValue(undefined);
    contacts.bulkDelete.mockResolvedValue({ deleted: 1 });
    contacts.bulkTags.mockResolvedValue({ updated: 1, skipped: 0 });
    imports.create.mockResolvedValue({ id: IMP, remaining: 10000 });
    imports.addRows.mockResolvedValue({
      created: 1,
      updated: 0,
      unchanged: 0,
      invalid: [],
      optInRecorded: 0,
    });
    imports.finish.mockResolvedValue({ id: IMP, status: 'finished' });
    imports.match.mockResolvedValue({ matches: [] });
  });

  const http = () => request(app.getHttpServer());
  const anyServiceCall = () =>
    allMocks.some((m) => Object.values(m).some((fn) => fn.mock.calls.length));

  const rowBody = {
    rows: [
      {
        name: 'Amy',
        phone: '0300 1234567',
        email: 'amy@example.com',
        tags: ['vip', 'lead'],
        optedIn: true,
      },
    ],
    defaultCountry: 'PK',
  };
  const importBody = {
    fileName: 'people.csv',
    format: 'csv',
    isGoogle: false,
    optIn: { channelId: 7, attested: true },
  };
  const tagsBody = { ids: [CID], tag: 'vip', action: 'add' };

  it('declares the 13 routes, each with its capability, behind the plan gate and the launch guard in order', () => {
    const proto = InboxContactsController.prototype;
    const expected: Record<string, string> = {
      list: 'inbox:view',
      tags: 'inbox:view',
      exportCsv: 'contacts:manage',
      get: 'inbox:view',
      create: 'inbox:reply',
      update: 'inbox:reply',
      remove: 'contacts:manage',
      bulkDelete: 'contacts:manage',
      bulkTags: 'inbox:reply',
      createImport: 'inbox:reply',
      importRows: 'inbox:reply',
      finishImport: 'inbox:reply',
      match: 'inbox:reply',
    };
    for (const [name, cap] of Object.entries(expected)) {
      const actual: unknown = Reflect.getMetadata(
        REQUIRE_CAPABILITY,
        proto[name as keyof typeof proto],
      );
      expect({ name, cap: actual }).toEqual({ name, cap });
    }
    expect(Reflect.getMetadata(REQUIRES_FEATURE, InboxContactsController)).toBe(
      'inbox:use',
    );
    expect(Reflect.getMetadata('__guards__', InboxContactsController)).toEqual([
      JwtAuthGuard,
      WhatsAppLaunchGuard,
      WorkspaceRoleGuard,
      PlanFeatureGuard,
    ]);
  });

  describe('every FE body passes the whitelist', () => {
    it('list passes the filters, the cursor and a numeric limit', async () => {
      await http()
        .get(`${BASE}?q=amy&tag=a&tag=b&cursor=abc&limit=20`)
        .expect(200);
      expect(read.list).toHaveBeenCalledWith(
        WS,
        expect.objectContaining({
          q: 'amy',
          tag: ['a', 'b'],
          cursor: 'abc',
          limit: 20,
        }),
      );
    });

    it('a page-2 cursor of a 300-character Urdu name gets past the DTO', async () => {
      // The cursor the list itself hands out (base64url of lower(name) + id).
      const cursor = encodeContactsCursor({ key: 'ع'.repeat(300), id: CID });
      expect(cursor.length).toBeGreaterThan(512);
      await http().get(`${BASE}?cursor=${cursor}`).expect(200);
      expect(read.list).toHaveBeenCalledWith(
        WS,
        expect.objectContaining({ cursor }),
      );
    });

    it('a single tag is read as a list of one', async () => {
      await http().get(`${BASE}?tag=a`).expect(200);
      expect(read.list).toHaveBeenCalledWith(
        WS,
        expect.objectContaining({ tag: ['a'] }),
      );
    });

    it('create takes every field, and a bare phone', async () => {
      const full = {
        name: 'Amy',
        phone: PHONE,
        email: 'amy@example.com',
        tags: ['vip'],
        defaultCountry: 'PK',
        source: 'new_message',
      };
      await http().post(BASE).send(full).expect(201);
      expect(contacts.create).toHaveBeenCalledWith(WS, 'user-1', full);
      await http()
        .post(BASE)
        .send({ phone: PHONE, source: 'new_message' })
        .expect(201);
    });

    it('update takes every field, and null clears name, phone and email', async () => {
      await http()
        .patch(`${BASE}/${CID}`)
        .send({
          name: 'Amy',
          phone: PHONE,
          email: 'amy@example.com',
          tags: [],
          defaultCountry: 'PK',
        })
        .expect(200);
      await http()
        .patch(`${BASE}/${CID}`)
        .send({ name: null, phone: null, email: null })
        .expect(200);
      expect(contacts.update).toHaveBeenLastCalledWith(WS, CID, {
        name: null,
        phone: null,
        email: null,
      });
    });

    it('bulk-delete and bulk-tags', async () => {
      const del = await http()
        .post(`${BASE}/bulk-delete`)
        .send({ ids: [CID] })
        .expect(200);
      expect(del.body).toEqual({ deleted: 1 });
      await http().post(`${BASE}/bulk-tags`).send(tagsBody).expect(200);
      expect(contacts.bulkTags).toHaveBeenCalledWith(WS, [CID], 'vip', 'add');
      await http()
        .post(`${BASE}/bulk-tags`)
        .send({ ...tagsBody, action: 'remove' })
        .expect(200);
    });

    it('createImport, with and without optIn', async () => {
      await http().post(`${BASE}/imports`).send(importBody).expect(201);
      expect(imports.create).toHaveBeenCalledWith(WS, 'user-1', importBody);
      const { optIn: _optIn, ...bare } = importBody;
      void _optIn;
      await http()
        .post(`${BASE}/imports`)
        .send({ ...bare, format: 'vcard', isGoogle: true })
        .expect(201);
    });

    it('importRows takes all five row fields and defaultCountry', async () => {
      const res = await http()
        .post(`${BASE}/imports/${IMP}/rows`)
        .send(rowBody)
        .expect(200);
      expect(res.body).toMatchObject({ created: 1 });
      expect(imports.addRows).toHaveBeenCalledWith(
        WS,
        'user-1',
        IMP,
        expect.objectContaining({ defaultCountry: 'PK' }),
      );
      const call = imports.addRows.mock.calls[0] as unknown[];
      expect((call[3] as { rows: unknown[] }).rows[0]).toEqual(rowBody.rows[0]);
    });

    it('importRows lets a bad email through (the service judges it per row)', async () => {
      await http()
        .post(`${BASE}/imports/${IMP}/rows`)
        .send({ rows: [{ email: 'not-an-email' }, { name: 'x' }] })
        .expect(200);
    });

    it('finish takes {} and { clientInvalid: 3 }', async () => {
      await http().post(`${BASE}/imports/${IMP}/finish`).send({}).expect(200);
      await http()
        .post(`${BASE}/imports/${IMP}/finish`)
        .send({ clientInvalid: 3 })
        .expect(200);
      expect(imports.finish).toHaveBeenLastCalledWith(WS, 'user-1', IMP, {
        clientInvalid: 3,
      });
    });

    it('match takes phones and emails, either or neither', async () => {
      await http()
        .post(`${BASE}/match`)
        .send({ phones: [PHONE], emails: ['a@x.co'] })
        .expect(200);
      expect(imports.match).toHaveBeenCalledWith(WS, {
        phones: [PHONE],
        emails: ['a@x.co'],
      });
      await http()
        .post(`${BASE}/match`)
        .send({ emails: ['a@x.co'] })
        .expect(200);
      await http().post(`${BASE}/match`).send({}).expect(200);
    });
  });

  describe('a spare field is 400', () => {
    it.each([
      ['create', 'post', BASE, { phone: PHONE, extra: 1 }],
      ['update', 'patch', `${BASE}/${CID}`, { name: 'A', extra: 1 }],
      ['bulk-delete', 'post', `${BASE}/bulk-delete`, { ids: [CID], extra: 1 }],
      ['bulk-tags', 'post', `${BASE}/bulk-tags`, { ...tagsBody, extra: 1 }],
      ['imports', 'post', `${BASE}/imports`, { ...importBody, extra: 1 }],
      [
        'imports optIn (nested)',
        'post',
        `${BASE}/imports`,
        { ...importBody, optIn: { channelId: 7, attested: true, extra: 1 } },
      ],
      [
        'rows (top level)',
        'post',
        `${BASE}/imports/${IMP}/rows`,
        { ...rowBody, extra: 1 },
      ],
      [
        'rows[0] (nested)',
        'post',
        `${BASE}/imports/${IMP}/rows`,
        { rows: [{ ...rowBody.rows[0], extra: 1 }] },
      ],
      ['finish', 'post', `${BASE}/imports/${IMP}/finish`, { extra: 1 }],
      ['match', 'post', `${BASE}/match`, { phones: [PHONE], extra: 1 }],
    ] as const)('%s', async (_name, method, url, body) => {
      await http()[method](url).send(body).expect(400);
      expect(anyServiceCall()).toBe(false);
    });

    it('a spare query parameter on the list', async () => {
      await http().get(`${BASE}?extra=1`).expect(400);
      expect(read.list).not.toHaveBeenCalled();
    });
  });

  describe('the caps are the gate', () => {
    const rowsUrl = `${BASE}/imports/${IMP}/rows`;
    const many = (n: number, make: (i: number) => unknown) =>
      Array.from({ length: n }, (_, i) => make(i));

    it('501 rows is 400, and no rows is 400', async () => {
      await http()
        .post(rowsUrl)
        .send({ rows: many(501, () => ({ name: 'A' })) })
        .expect(400);
      await http().post(rowsUrl).send({ rows: [] }).expect(400);
      expect(imports.addRows).not.toHaveBeenCalled();
    });

    it('500 rows is accepted', async () => {
      await http()
        .post(rowsUrl)
        .send({ rows: many(500, () => ({ name: 'A' })) })
        .expect(200);
    });

    it.each([
      ['name > 255', { name: 'a'.repeat(256) }],
      ['phone > 32', { phone: '1'.repeat(33) }],
      ['email > 320', { email: 'a'.repeat(321) }],
      ['21 tags', { tags: many(21, (i) => `t${i}`) }],
      ['a tag > 40', { tags: ['a'.repeat(41)] }],
      ['optedIn not boolean', { optedIn: 'yes' }],
      ['name null', { name: null }],
    ])('an import row with %s is 400', async (_n, row) => {
      await http()
        .post(rowsUrl)
        .send({ rows: [{ phone: PHONE, ...row }] })
        .expect(400);
      await http()
        .post(BASE)
        .send({ phone: PHONE, ...row })
        .expect(400);
      expect(anyServiceCall()).toBe(false);
    });

    it('create and update hold the same field caps', async () => {
      for (const bad of [
        { name: 'a'.repeat(256) },
        { phone: '1'.repeat(33) },
        { email: 'a'.repeat(321) },
        { tags: many(21, (i) => `t${i}`) },
        { tags: ['a'.repeat(41)] },
        { tags: 'vip' },
      ]) {
        await http().patch(`${BASE}/${CID}`).send(bad).expect(400);
      }
      expect(contacts.update).not.toHaveBeenCalled();
    });

    it('create refuses an unknown source, and update has no source', async () => {
      await http().post(BASE).send({ phone: PHONE, source: 'csv' }).expect(400);
      await http()
        .patch(`${BASE}/${CID}`)
        .send({ source: 'manual' })
        .expect(400);
    });

    it('defaultCountry must be exactly 2 characters on create, update and rows', async () => {
      for (const defaultCountry of ['', 'P', 'PAK']) {
        await http()
          .post(BASE)
          .send({ phone: PHONE, defaultCountry })
          .expect(400);
        await http()
          .patch(`${BASE}/${CID}`)
          .send({ defaultCountry })
          .expect(400);
        await http()
          .post(rowsUrl)
          .send({ rows: [{ phone: PHONE }], defaultCountry })
          .expect(400);
      }
      expect(anyServiceCall()).toBe(false);
    });

    it('bulk ids: each a UUID, 1 to 500', async () => {
      for (const ids of [[], ['nope'], [CID, 5], many(501, () => CID)]) {
        await http().post(`${BASE}/bulk-delete`).send({ ids }).expect(400);
        await http()
          .post(`${BASE}/bulk-tags`)
          .send({ ...tagsBody, ids })
          .expect(400);
      }
      await http()
        .post(`${BASE}/bulk-delete`)
        .send({ ids: many(500, () => CID) })
        .expect(200);
      expect(contacts.bulkDelete).toHaveBeenCalledTimes(1);
    });

    it('bulk tag: not empty, not blank, at most 40, add or remove', async () => {
      for (const tag of ['', '   ', 'a'.repeat(41), 5]) {
        await http()
          .post(`${BASE}/bulk-tags`)
          .send({ ...tagsBody, tag })
          .expect(400);
      }
      await http()
        .post(`${BASE}/bulk-tags`)
        .send({ ...tagsBody, action: 'toggle' })
        .expect(400);
      expect(contacts.bulkTags).not.toHaveBeenCalled();
      await http()
        .post(`${BASE}/bulk-tags`)
        .send({ ...tagsBody, tag: '  vip  ' })
        .expect(200);
      expect(contacts.bulkTags).toHaveBeenCalledWith(WS, [CID], 'vip', 'add');
    });

    it('the import opens with 1-255 file name, a known format, a boolean isGoogle', async () => {
      for (const bad of [
        { fileName: '' },
        { fileName: 'a'.repeat(256) },
        { format: 'xlsx' },
        { isGoogle: 'no' },
        { isGoogle: undefined },
        { fileName: undefined },
      ]) {
        await http()
          .post(`${BASE}/imports`)
          .send({ ...importBody, ...bad })
          .expect(400);
      }
      expect(imports.create).not.toHaveBeenCalled();
    });

    it('attested: false (or missing, or a string) is 400, and channelId must be a positive integer', async () => {
      for (const optIn of [
        { channelId: 7, attested: false },
        { channelId: 7 },
        { channelId: 7, attested: 'true' },
        { channelId: 0, attested: true },
        { channelId: 1.5, attested: true },
        { channelId: '7', attested: true },
      ]) {
        await http()
          .post(`${BASE}/imports`)
          .send({ ...importBody, optIn })
          .expect(400);
      }
      expect(imports.create).not.toHaveBeenCalled();
    });

    it('finish refuses clientInvalid below 0, above 10000 and fractions', async () => {
      for (const clientInvalid of [-1, 10001, 1.5, '3']) {
        await http()
          .post(`${BASE}/imports/${IMP}/finish`)
          .send({ clientInvalid })
          .expect(400);
      }
      expect(imports.finish).not.toHaveBeenCalled();
      await http()
        .post(`${BASE}/imports/${IMP}/finish`)
        .send({ clientInvalid: 10000 })
        .expect(200);
    });

    it('match refuses a non-E.164 phone, and its 400 does not repeat the number', async () => {
      const typed = '03001234567';
      const res = await http()
        .post(`${BASE}/match`)
        .send({ phones: [typed] })
        .expect(400);
      expect(JSON.stringify(res.body)).not.toContain(typed);
      expect(JSON.stringify(res.body)).not.toContain('3001234567');
      expect(imports.match).not.toHaveBeenCalled();
    });

    it('match refuses 501 phones, 501 emails and an over-long email', async () => {
      await http()
        .post(`${BASE}/match`)
        .send({ phones: many(501, () => PHONE) })
        .expect(400);
      await http()
        .post(`${BASE}/match`)
        .send({ emails: many(501, () => 'a@x.co') })
        .expect(400);
      await http()
        .post(`${BASE}/match`)
        .send({ emails: ['a'.repeat(321)] })
        .expect(400);
      expect(imports.match).not.toHaveBeenCalled();
      await http()
        .post(`${BASE}/match`)
        .send({ phones: many(500, () => PHONE) })
        .expect(200);
    });

    it('list: limit must be an integer 1-100, tags at most 10 of 40, q 64, cursor 6000', async () => {
      for (const qs of [
        'limit=abc',
        'limit=0',
        'limit=101',
        'limit=1.5',
        `q=${'a'.repeat(65)}`,
        `cursor=${'a'.repeat(6001)}`,
        `tag=${'a'.repeat(41)}`,
        many(11, (i) => `tag=t${i}`).join('&'),
      ]) {
        await http().get(`${BASE}?${qs}`).expect(400);
      }
      expect(read.list).not.toHaveBeenCalled();
      await http().get(`${BASE}?limit=100`).expect(200);
    });

    it('export holds the q and tag caps and refuses list-only parameters', async () => {
      await http()
        .get(`${BASE}/export?q=${'a'.repeat(65)}`)
        .expect(400);
      await http().get(`${BASE}/export?limit=5`).expect(400);
      expect(read.exportCsv).not.toHaveBeenCalled();
    });
  });

  describe('ids in the path', () => {
    it('a contact id or import id that is not a UUID never reaches a service', async () => {
      await http().get(`${BASE}/nope`).expect(400);
      await http().patch(`${BASE}/nope`).send({ name: 'A' }).expect(400);
      await http().delete(`${BASE}/nope`).expect(400);
      await http().post(`${BASE}/imports/nope/rows`).send(rowBody).expect(400);
      await http().post(`${BASE}/imports/nope/finish`).send({}).expect(400);
      await http().get('/inbox/workspaces/nope/contacts').expect(400);
      expect(anyServiceCall()).toBe(false);
    });

    it('GET tags is not read as a contact id', async () => {
      await http().get(`${BASE}/tags`).expect(200);
      expect(read.tags).toHaveBeenCalledWith(WS);
      expect(read.get).not.toHaveBeenCalled();
    });

    it('GET export is not read as a contact id', async () => {
      roles.getRole.mockResolvedValue('ADMIN');
      await http().get(`${BASE}/export`).expect(200);
      expect(read.exportCsv).toHaveBeenCalled();
      expect(read.get).not.toHaveBeenCalled();
    });

    it('a contact id and the workspace reach the service', async () => {
      await http().get(`${BASE}/${CID}`).expect(200);
      expect(read.get).toHaveBeenCalledWith(WS, CID);
      await http().patch(`${BASE}/${CID}`).send({ name: 'A' }).expect(200);
      expect(contacts.update).toHaveBeenCalledWith(WS, CID, { name: 'A' });
    });
  });

  describe('roles', () => {
    it('a GUEST reads (200 on GET /) but cannot write (403 on POST /)', async () => {
      roles.getRole.mockResolvedValue('GUEST');
      await http().get(BASE).expect(200);
      await http().get(`${BASE}/tags`).expect(200);
      await http().get(`${BASE}/${CID}`).expect(200);
      await http().post(BASE).send({ phone: PHONE }).expect(403);
      await http().patch(`${BASE}/${CID}`).send({ name: 'A' }).expect(403);
      await http().post(`${BASE}/bulk-tags`).send(tagsBody).expect(403);
      await http().post(`${BASE}/imports`).send(importBody).expect(403);
      await http().post(`${BASE}/match`).send({}).expect(403);
      expect(contacts.create).not.toHaveBeenCalled();
      expect(imports.create).not.toHaveBeenCalled();
    });

    it('a MEMBER adds (201) but cannot delete, bulk-delete or export (403)', async () => {
      roles.getRole.mockResolvedValue('MEMBER');
      await http().post(BASE).send({ phone: PHONE }).expect(201);
      await http().delete(`${BASE}/${CID}`).expect(403);
      await http()
        .post(`${BASE}/bulk-delete`)
        .send({ ids: [CID] })
        .expect(403);
      await http().get(`${BASE}/export`).expect(403);
      expect(contacts.remove).not.toHaveBeenCalled();
      expect(contacts.bulkDelete).not.toHaveBeenCalled();
      expect(read.exportCsv).not.toHaveBeenCalled();
    });

    it('an ADMIN deletes (204, no body), bulk-deletes (200) and exports (200)', async () => {
      roles.getRole.mockResolvedValue('ADMIN');
      const del = await http().delete(`${BASE}/${CID}`).expect(204);
      expect(del.text).toBe('');
      expect(contacts.remove).toHaveBeenCalledWith(WS, CID);
      await http()
        .post(`${BASE}/bulk-delete`)
        .send({ ids: [CID] })
        .expect(200);
      await http().get(`${BASE}/export`).expect(200);
    });
  });

  it('export sends CSV headers', async () => {
    roles.getRole.mockResolvedValue('ADMIN');
    const res = await http().get(`${BASE}/export?q=amy&tag=vip`).expect(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="contacts-2026-12-19.csv"',
    );
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toBe('\uFEFFName,Phone\r\n');
    expect(read.exportCsv).toHaveBeenCalledWith(
      WS,
      expect.objectContaining({ q: 'amy', tag: ['vip'] }),
    );
  });

  it('a non-tester is 403 WHATSAPP_COMING_SOON and nothing is called', async () => {
    launch.open = false;
    const res = await http().get(BASE).expect(403);
    expect(res.body).toMatchObject({
      statusCode: 403,
      code: 'WHATSAPP_COMING_SOON',
      message: 'WhatsApp is coming soon.',
    });
    await http().post(BASE).send({ phone: PHONE }).expect(403);
    await http().get(`${BASE}/export`).expect(403);
    expect(anyServiceCall()).toBe(false);
  });
});
