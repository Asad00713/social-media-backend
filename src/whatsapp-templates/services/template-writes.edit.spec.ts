import type { HttpException } from '@nestjs/common';

// The real Graph client runs over a stubbed global fetch, so the edit URL and
// body are asserted as Meta would receive them. undici is stubbed too and
// must never be reached.
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: jest.fn(() =>
    Promise.reject(new Error('undici fetch is stubbed in this spec')),
  ),
}));

import { fetch as undiciFetch } from 'undici';
import { whatsappGraphBase } from '../../channels/services/meta-graph';
import { workspace } from '../../drizzle/schema/workspace.schema';
import {
  IMAGE_SAMPLE,
  otpSpecWith,
  READINESS_OK,
  specWith,
} from '../lib/__fixtures__/rules.fixtures';
import { TemplateGraphClient } from '../meta/template-graph.client';
import * as specModule from '../spec/whatsapp-template-spec';
import { compileSpec } from '../spec/whatsapp-template-spec';
import type { TemplateSpec } from '../types/template-spec.types';
import { templateError } from '../whatsapp-template-errors';
import { TemplateWritesService } from './template-writes.service';

const WS = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const WABA = '1234';
const META_ID = '546151681022936';
const TOKEN = 'EAAG-channel-token';
const NOW = new Date('2026-12-15T10:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const APP = { packageName: 'com.daybreak.app', signatureHash: 'K8a/AZ3cl2d' };
const SUNDAY = 'Fresh beans every Sunday. Reply STOP to opt out.';

const undici = undiciFetch as unknown as jest.Mock;
let fetchSpy: jest.SpyInstance;

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** A drizzle stand-in: the workspace time zone read; `transaction` runs its body. */
function fakeDb(timezone = 'UTC') {
  const tx = { name: 'tx' };
  const db = {
    transaction: jest.fn((fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    select: jest.fn(() => {
      let table: unknown;
      const chain = {
        from: (t: unknown) => {
          table = t;
          return chain;
        },
        where: () => chain,
        limit: () => Promise.resolve(table === workspace ? [{ timezone }] : []),
      };
      return chain;
    }),
  };
  return { db, tx };
}

function metaRow(spec: TemplateSpec = specWith(), over = {}) {
  return {
    id: ID,
    workspaceId: WS,
    channelId: 41,
    wabaId: WABA,
    metaTemplateId: META_ID,
    name: 'weekend_box',
    language: 'en_US',
    category: spec.category,
    requestedCategory: spec.category,
    status: 'APPROVED',
    templateType: spec.type,
    firstApprovedAt: new Date('2026-11-01T00:00:00.000Z'),
    lastSubmitError: null,
    spec,
    ...over,
  };
}

const DETAIL = { id: ID, status: 'PENDING' };

/** What `resolveSamples` answered, passed on to `uploadSamples` as is. */
const RESOLVED = [
  {
    slot: {
      path: 'header.sample',
      format: 'IMAGE',
      ref: IMAGE_SAMPLE,
      slot: 'header',
    },
    sample: {
      kind: 'r2',
      key: 'wa-samples/weekend-box.jpg',
      name: 'weekend-box.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 412000,
    },
  },
];

function setup(
  o: { row?: ReturnType<typeof metaRow>; editTimes?: Date[] } = {},
) {
  const { db, tx } = fakeDb();
  const repo = {
    storeEdited: jest.fn().mockResolvedValue({ outcome: 'stored' }),
    storeLocalEdit: jest.fn().mockResolvedValue(true),
    setLastSubmitError: jest.fn().mockResolvedValue(undefined),
  };
  const reads = {
    findRowInWorkspace: jest.fn().mockResolvedValue(o.row ?? metaRow()),
    getLanguageDetail: jest.fn().mockResolvedValue(DETAIL),
  };
  const names = { check: jest.fn(), addLock: jest.fn() };
  const wabas = {
    resolveActing: jest.fn().mockResolvedValue({
      channelId: 41,
      accessToken: TOKEN,
      phoneNumberIds: ['p1'],
    }),
  };
  const events = {
    record: jest.fn().mockResolvedValue(undefined),
    editTimes: jest.fn().mockResolvedValue(o.editTimes ?? []),
  };
  const media = {
    resolveSamples: jest.fn().mockResolvedValue([]),
    uploadSamples: jest.fn().mockResolvedValue({}),
  };
  const readiness = { get: jest.fn().mockResolvedValue(READINESS_OK) };
  const graph = new TemplateGraphClient();
  const notifier = { notify: jest.fn() };
  const service = new TemplateWritesService(
    db as never,
    repo as never,
    reads as never,
    names as never,
    wabas as never,
    events as never,
    media as never,
    readiness as never,
    graph,
    notifier as never,
  );
  const edit = (spec: TemplateSpec, ttlSeconds: number | null = null) =>
    service.edit(WS, USER, ID, { spec, ttlSeconds });
  return { db, tx, repo, reads, events, media, wabas, notifier, edit };
}

/** The rejection's HTTP status and §5.0 body. */
async function refusal(p: Promise<unknown>) {
  const err = (await p.then(
    () => {
      throw new Error('expected a refusal');
    },
    (e: unknown) => e,
  )) as HttpException;
  return { status: err.getStatus(), body: err.getResponse() as any };
}

/** The one Graph call: URL, method and parsed JSON body. */
function metaCall() {
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
  return {
    url,
    method: init.method,
    body: JSON.parse(init.body as string) as Record<string, unknown>,
    auth: (init.headers as Record<string, string>).Authorization,
  };
}

beforeEach(() => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
  });
  fetchSpy = jest
    .spyOn(global, 'fetch')
    .mockImplementation(() => Promise.resolve(reply({ success: true })));
  undici.mockClear();
});

afterEach(() => {
  jest.useRealTimers();
  fetchSpy.mockRestore();
  jest.restoreAllMocks();
  expect(undici).not.toHaveBeenCalled();
});

describe('TemplateWritesService.edit', () => {
  // ------------------------------------------------------------- quota

  it('APPROVED with one counted edit 3 h ago → 429 EDIT_QUOTA_DAY, nextEditAt = that edit + 24 h, no Meta call', async () => {
    const lastEdit = new Date(NOW.getTime() - 3 * HOUR_MS);
    const s = setup({ editTimes: [lastEdit] });

    const r = await refusal(s.edit(specWith({ body: { text: SUNDAY } })));

    expect(r.status).toBe(429);
    expect(r.body).toEqual({
      statusCode: 429,
      code: 'EDIT_QUOTA_DAY',
      message:
        'Approved templates can be edited once a day. Try again after Dec 16, 7:00 AM.',
      details: {
        nextEditAt: new Date(lastEdit.getTime() + DAY_MS).toISOString(),
      },
    });
    expect(s.events.editTimes).toHaveBeenCalledWith(ID);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(s.media.uploadSamples).not.toHaveBeenCalled();
    expect(s.repo.storeEdited).not.toHaveBeenCalled();
  });

  it('ten counted edits within 30 days → 429 EDIT_QUOTA_MONTH with the date the oldest ages out', async () => {
    const times = Array.from(
      { length: 10 },
      (_, i) => new Date(NOW.getTime() - (11 - i) * DAY_MS),
    );
    const s = setup({ editTimes: times });

    const r = await refusal(s.edit(specWith({ body: { text: SUNDAY } })));

    expect(r.status).toBe(429);
    expect(r.body).toEqual({
      statusCode: 429,
      code: 'EDIT_QUOTA_MONTH',
      message:
        'Approved templates can be edited 10 times in 30 days. Try again after Jan 3.',
      details: {
        nextEditAt: new Date(times[0].getTime() + 30 * DAY_MS).toISOString(),
      },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a REJECTED row with ten edits today is allowed (unlimited) and its edit does not count', async () => {
    const today = Array.from(
      { length: 10 },
      (_, i) => new Date(NOW.getTime() - (i + 1) * 60_000),
    );
    const s = setup({
      row: metaRow(specWith(), { status: 'REJECTED' }),
      editTimes: today,
    });

    await expect(s.edit(specWith({ body: { text: SUNDAY } }))).resolves.toEqual(
      { httpStatus: 200, body: DETAIL },
    );
    expect(s.events.editTimes).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // In review again; Meta's quota is for approved templates only.
    expect(s.repo.storeEdited.mock.calls[0][3].statusPatch.status).toBe(
      'PENDING',
    );
    expect(s.events.record.mock.calls[0][1].data).toEqual({
      countsTowardQuota: false,
    });
  });

  // ------------------------------------------------------- not editable

  it.each(['PENDING', 'IN_APPEAL'])(
    '%s with a change Meta would receive → 409 NOT_EDITABLE with details.status',
    async (status) => {
      const s = setup({ row: metaRow(specWith(), { status }) });
      const r = await refusal(s.edit(specWith({ body: { text: SUNDAY } })));
      expect(r.status).toBe(409);
      expect(r.body).toEqual({
        statusCode: 409,
        code: 'NOT_EDITABLE',
        message: 'Can’t edit while Meta reviews it.',
        details: { status },
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(s.repo.storeLocalEdit).not.toHaveBeenCalled();
    },
  );

  it.each(['DRAFT', 'SUBMITTING', 'DELETED', 'PENDING_DELETION'])(
    '%s → 409 NOT_EDITABLE even for a local-only change: nothing saved',
    async (status) => {
      const s = setup({ row: metaRow(specWith(), { status }) });
      const r = await refusal(
        s.edit(specWith({ categoryHintDismissedFor: 'h:5f1c' })),
      );
      expect(r.status).toBe(409);
      expect(r.body).toEqual({
        statusCode: 409,
        code: 'NOT_EDITABLE',
        message: 'Can’t edit while Meta reviews it.',
        details: { status },
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(s.repo.storeLocalEdit).not.toHaveBeenCalled();
    },
  );

  it('an OTHER row (or one with no spec) → 409 NOT_EDITABLE with the NEW WhatsApp Manager copy', async () => {
    for (const over of [{ templateType: 'OTHER' }, { spec: null }]) {
      const s = setup({ row: metaRow(specWith(), over) as never });
      const r = await refusal(s.edit(specWith()));
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({
        code: 'NOT_EDITABLE',
        message:
          'This kind of template can only be edited in WhatsApp Manager.',
      });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // --------------------------------------------------------- validation

  it('category MARKETING on a UTILITY row → 422 type.pair on category', async () => {
    const s = setup({ row: metaRow(specWith({ category: 'UTILITY' })) });
    const r = await refusal(s.edit(specWith({ category: 'MARKETING' })));
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('VALIDATION_FAILED');
    expect(r.body.details.issues).toEqual([
      {
        path: 'category',
        rule: 'type.pair',
        message: 'The category can’t be changed after submitting.',
      },
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a spec that fails the shape check → 422 before the quota or Meta', async () => {
    const s = setup();
    const r = await refusal(
      s.edit({ ...specWith(), version: 2 } as unknown as TemplateSpec),
    );
    expect(r.status).toBe(422);
    expect(r.body.details.issues[0]).toMatchObject({
      path: 'version',
      rule: 'shape',
    });
    expect(s.events.editTimes).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a §6 rule failure (Marketing with a TTL) → 422 ttl.range, no Meta call', async () => {
    const s = setup();
    const r = await refusal(s.edit(specWith({ body: { text: SUNDAY } }), 600));
    expect(r.status).toBe(422);
    expect(
      r.body.details.issues.map((i: { rule: string }) => i.rule),
    ).toContain('ttl.range');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // ----------------------------------------------------------- success

  it('happy APPROVED: POST {base}/{metaTemplateId} with compileSpec components; row → PENDING; edited { countsTowardQuota: true }', async () => {
    const s = setup();
    const spec = specWith({ body: { text: SUNDAY } });

    const result = await s.edit(spec);

    expect(result).toEqual({ httpStatus: 200, body: DETAIL });
    const call = metaCall();
    expect(call.url).toBe(`${whatsappGraphBase()}/${META_ID}`);
    expect(call.method).toBe('POST');
    expect(call.auth).toBe(`Bearer ${TOKEN}`);
    const compiled = compileSpec(spec, {});
    // Marketing: never a TTL; nothing but the edit fields.
    expect(call.body).toEqual({
      components: compiled.components,
      parameter_format: 'POSITIONAL',
    });

    expect(s.repo.storeEdited).toHaveBeenCalledWith(
      s.tx,
      ID,
      // Only over the status read before Meta was called.
      'APPROVED',
      expect.objectContaining({
        spec,
        parameterFormat: 'POSITIONAL',
        templateType: 'DEFAULT',
        ttlSeconds: undefined,
        userId: USER,
        at: NOW,
        statusPatch: expect.objectContaining({
          status: 'PENDING',
          metaUpdatedAt: NOW,
        }),
      }),
    );
    // Our edit body (handles) is never stored as components.
    expect(s.repo.storeEdited.mock.calls[0][3]).not.toHaveProperty(
      'components',
    );
    expect(s.events.record.mock.calls.map((c) => c[1])).toEqual([
      expect.objectContaining({
        templateId: ID,
        workspaceId: WS,
        type: 'edited',
        fromStatus: 'APPROVED',
        toStatus: 'PENDING',
        data: { countsTowardQuota: true },
        actorUserId: USER,
      }),
      expect.objectContaining({
        type: 'status_changed',
        fromStatus: 'APPROVED',
        toStatus: 'PENDING',
        actorUserId: USER,
      }),
    ]);
    // One transaction for the row and its History.
    expect(s.db.transaction).toHaveBeenCalledTimes(1);
    expect(s.events.record.mock.calls.every((c) => c[0] === s.tx)).toBe(true);
    expect(s.repo.setLastSubmitError).not.toHaveBeenCalled();
    expect(s.notifier.notify).not.toHaveBeenCalled();
  });

  it('a PAUSED row edited: in review again, its pause cleared', async () => {
    const s = setup({
      row: metaRow(specWith(), {
        status: 'PAUSED',
        pauseReason: 'FIRST_PAUSE',
      }),
    });
    await s.edit(specWith({ body: { text: SUNDAY } }));
    expect(s.repo.storeEdited.mock.calls[0][3].statusPatch).toMatchObject({
      status: 'PENDING',
      pauseReason: null,
      pausedUntil: null,
    });
  });

  it('OTP-only edit on APPROVED: an exhausted quota is ignored, the row stays APPROVED, edited { countsTowardQuota: false }', async () => {
    const before = otpSpecWith({ deliveryType: 'COPY_CODE' });
    const s = setup({
      row: metaRow(before),
      editTimes: [new Date(NOW.getTime() - HOUR_MS)],
    });
    const after = otpSpecWith({
      deliveryType: 'ONE_TAP',
      supportedApps: [APP],
    });

    await expect(s.edit(after, 600)).resolves.toEqual({
      httpStatus: 200,
      body: DETAIL,
    });

    expect(s.events.editTimes).not.toHaveBeenCalled();
    const call = metaCall();
    expect(call.body).toEqual({
      components: compileSpec(after, {}).components,
      parameter_format: 'POSITIONAL',
      message_send_ttl_seconds: 600,
    });
    const stored = s.repo.storeEdited.mock.calls[0][3];
    expect(stored.statusPatch).toBeNull();
    expect(stored.ttlSeconds).toBe(600);
    expect(s.events.record).toHaveBeenCalledTimes(1);
    expect(s.events.record.mock.calls[0][1]).toMatchObject({
      type: 'edited',
      fromStatus: 'APPROVED',
      toStatus: 'APPROVED',
      data: { countsTowardQuota: false },
    });
  });

  it('Utility: the body’s ttlSeconds is sent and stored; a null sends none and leaves the column', async () => {
    const utility = specWith({ category: 'UTILITY' });
    const s = setup({ row: metaRow(utility) });

    await s.edit(utility, 3600);
    expect(metaCall().body.message_send_ttl_seconds).toBe(3600);
    expect(s.repo.storeEdited.mock.calls[0][3]).toMatchObject({
      ttlSeconds: 3600,
      spec: { ...utility, ttlSeconds: 3600 },
    });

    fetchSpy.mockClear();
    await s.edit(specWith({ category: 'UTILITY', body: { text: SUNDAY } }));
    expect(metaCall().body).not.toHaveProperty('message_send_ttl_seconds');
    expect(s.repo.storeEdited.mock.calls[1][3].ttlSeconds).toBeUndefined();
  });

  it('clearing a stored validity → 422 ttl.clear on ttlSeconds, before the quota and any Meta call, nothing recorded', async () => {
    const utility = specWith({ category: 'UTILITY', ttlSeconds: 600 });
    const s = setup({
      row: metaRow(utility),
      // Would be refused as spent if the quota were read first.
      editTimes: [new Date(NOW.getTime() - HOUR_MS)],
    });

    const r = await refusal(s.edit(specWith({ category: 'UTILITY' }), null));

    expect(r.status).toBe(422);
    expect(r.body.code).toBe('VALIDATION_FAILED');
    expect(r.body.details.issues).toEqual([
      {
        path: 'ttlSeconds',
        rule: 'ttl.clear',
        message: 'Validity can’t be removed yet.',
      },
    ]);
    expect(s.events.editTimes).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(s.media.uploadSamples).not.toHaveBeenCalled();
    expect(s.repo.storeEdited).not.toHaveBeenCalled();
    expect(s.repo.storeLocalEdit).not.toHaveBeenCalled();
    expect(s.events.record).not.toHaveBeenCalled();
  });

  it('clearing the passcode validity of an Authentication template is refused the same way', async () => {
    const before = otpSpecWith({ deliveryType: 'COPY_CODE' });
    const s = setup({ row: metaRow(before) });

    const r = await refusal(s.edit(before, null));

    expect(r.status).toBe(422);
    expect(r.body.details.issues).toEqual([
      expect.objectContaining({ path: 'ttlSeconds', rule: 'ttl.clear' }),
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(s.repo.storeEdited).not.toHaveBeenCalled();
  });

  it('changing a stored validity to another value still goes to Meta (600 → 3600)', async () => {
    const utility = specWith({ category: 'UTILITY', ttlSeconds: 600 });
    const s = setup({ row: metaRow(utility) });

    await expect(
      s.edit(specWith({ category: 'UTILITY' }), 3600),
    ).resolves.toMatchObject({ httpStatus: 200 });

    expect(metaCall().body.message_send_ttl_seconds).toBe(3600);
    expect(s.repo.storeEdited.mock.calls[0][3]).toMatchObject({
      ttlSeconds: 3600,
    });
  });

  it('a template with no stored validity that stays without one is unaffected, and a local-only save that keeps the validity too', async () => {
    const none = specWith({ category: 'UTILITY' });
    const a = setup({ row: metaRow(none) });
    await a.edit(specWith({ category: 'UTILITY', body: { text: SUNDAY } }));
    expect(metaCall().body).not.toHaveProperty('message_send_ttl_seconds');

    fetchSpy.mockClear();
    const kept = specWith({ category: 'UTILITY', ttlSeconds: 600 });
    const b = setup({ row: metaRow(kept) });
    await b.edit(
      specWith({
        category: 'UTILITY',
        ttlSeconds: 600,
        categoryHintDismissedFor: 'h:5f1c',
      }),
      600,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(b.repo.storeLocalEdit).toHaveBeenCalledTimes(1);
  });

  it('every media sample is uploaded again and its handle sent (components is a full replace)', async () => {
    const spec = specWith({
      header: { format: 'IMAGE', sample: IMAGE_SAMPLE, whenSending: 'ask' },
    });
    const s = setup({ row: metaRow(spec) });
    s.media.resolveSamples.mockResolvedValue(RESOLVED);
    s.media.uploadSamples.mockResolvedValue({ header: '4::aW1hZ2U=' });

    await s.edit({ ...spec, body: { text: SUNDAY } });

    expect(s.media.resolveSamples).toHaveBeenCalledWith(
      WS,
      expect.objectContaining({ header: spec.header }),
    );
    // Resolved once; the upload reuses what was resolved.
    expect(s.media.resolveSamples).toHaveBeenCalledTimes(1);
    expect(s.media.uploadSamples).toHaveBeenCalledWith({
      workspaceId: WS,
      wabaId: WABA,
      accessToken: TOKEN,
      spec: expect.objectContaining({ header: spec.header }),
      resolved: RESOLVED,
    });
    expect(metaCall().body.components).toContainEqual(
      expect.objectContaining({
        type: 'HEADER',
        format: 'IMAGE',
        example: { header_handle: ['4::aW1hZ2U='] },
      }),
    );
  });

  // ------------------------------------------------------------ errors

  it('Meta 100 → 422 META_REJECTED_REQUEST; spec and status unchanged, only last_submit_error set', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(
        reply(
          {
            error: {
              message: 'Invalid parameter',
              type: 'OAuthException',
              code: 100,
              error_user_msg: 'The body has too many variables.',
              fbtrace_id: 'AbC',
            },
          },
          400,
        ),
      ),
    );
    const s = setup();

    const r = await refusal(s.edit(specWith({ body: { text: SUNDAY } })));

    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({
      code: 'META_REJECTED_REQUEST',
      message:
        'Meta didn’t accept this template: The body has too many variables.',
    });
    expect(s.repo.storeEdited).not.toHaveBeenCalled();
    expect(s.events.record).not.toHaveBeenCalled();
    expect(s.repo.setLastSubmitError).toHaveBeenCalledWith(s.db, ID, {
      code: 'META_REJECTED_REQUEST',
      message:
        'Meta didn’t accept this template: The body has too many variables.',
      metaCode: 100,
      metaSubcode: null,
      at: NOW.toISOString(),
    });
  });

  it('Meta 190 → 409 META_TOKEN_INVALID, last_submit_error set', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(reply({ error: { message: 'Expired', code: 190 } }, 401)),
    );
    const s = setup();
    const r = await refusal(s.edit(specWith({ body: { text: SUNDAY } })));
    expect(r.body.code).toBe('META_TOKEN_INVALID');
    expect(r.status).toBe(409);
    expect(s.repo.setLastSubmitError.mock.calls[0][2].code).toBe(
      'META_TOKEN_INVALID',
    );
  });

  it.each([
    [
      'no answer (dropped connection)',
      () => Promise.reject(new TypeError('fetch failed')),
    ],
    [
      'HTTP 500',
      () => Promise.resolve(reply({ error: { message: 'x', code: 1 } }, 500)),
    ],
  ])(
    '%s → 202 with the row as it stands; nothing stored, no last_submit_error',
    async (_label, answer) => {
      fetchSpy.mockImplementation(answer);
      const s = setup();
      const current = { id: ID, status: 'APPROVED' };
      s.reads.getLanguageDetail.mockResolvedValue(current);

      await expect(
        s.edit(specWith({ body: { text: SUNDAY } })),
      ).resolves.toEqual({ httpStatus: 202, body: current });
      expect(s.repo.storeEdited).not.toHaveBeenCalled();
      expect(s.repo.setLastSubmitError).not.toHaveBeenCalled();
      expect(s.events.record).not.toHaveBeenCalled();
    },
  );

  it('a sample that cannot be uploaded → 502 HEADER_UPLOAD_FAILED, no edit call, nothing recorded', async () => {
    const spec = specWith({
      header: { format: 'IMAGE', sample: IMAGE_SAMPLE, whenSending: 'ask' },
    });
    const s = setup({ row: metaRow(spec) });
    s.media.uploadSamples.mockRejectedValue(new Error('socket hang up'));

    const r = await refusal(s.edit({ ...spec, body: { text: SUNDAY } }));

    expect(r.status).toBe(502);
    expect(r.body.code).toBe('HEADER_UPLOAD_FAILED');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(s.repo.setLastSubmitError).not.toHaveBeenCalled();
  });

  it('no active number for the WABA → 409 NO_ACTIVE_CHANNEL from the resolver, no Meta call', async () => {
    const s = setup();
    s.wabas.resolveActing.mockRejectedValue(
      templateError('NO_ACTIVE_CHANNEL', { details: { wabaId: WABA } }),
    );
    const r = await refusal(s.edit(specWith({ body: { text: SUNDAY } })));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('NO_ACTIVE_CHANNEL');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // ------------------------------------------------------- local only

  it('only Schedura’s own fields changed (Meta’s body identical) → saved locally: no Meta call, no quota read, no status change, no event', async () => {
    // The day quota is spent: a local save must not care.
    const s = setup({ editTimes: [new Date(NOW.getTime() - HOUR_MS)] });
    const spec = specWith({ categoryHintDismissedFor: 'h:5f1c' });

    await expect(s.edit(spec)).resolves.toEqual({
      httpStatus: 200,
      body: DETAIL,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(s.events.editTimes).not.toHaveBeenCalled();
    expect(s.wabas.resolveActing).not.toHaveBeenCalled();
    expect(s.media.uploadSamples).not.toHaveBeenCalled();
    expect(s.repo.storeEdited).not.toHaveBeenCalled();
    expect(s.repo.storeLocalEdit).toHaveBeenCalledWith(s.db, ID, {
      spec,
      userId: USER,
      at: NOW,
    });
    expect(s.events.record).not.toHaveBeenCalled();
  });

  it.each(['PENDING', 'IN_APPEAL'])(
    'a %s row saves a local-only change (fill-from): no Meta call, no quota, status unchanged, no event',
    async (status) => {
      const before = specWith({
        category: 'UTILITY',
        body: { text: 'Hi {{1}}, your order is on its way.' },
        variables: [
          {
            component: 'BODY',
            key: '1',
            sample: 'Pablo',
            fillFrom: { kind: 'ask' },
          },
        ],
      });
      const s = setup({ row: metaRow(before, { status }) });
      // Only where {{1}} is filled from changes: Meta's body is identical.
      const after: TemplateSpec = {
        ...before,
        variables: [
          { ...before.variables[0], fillFrom: { kind: 'contact.first_name' } },
        ],
      };

      await expect(s.edit(after)).resolves.toEqual({
        httpStatus: 200,
        body: DETAIL,
      });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(undici).not.toHaveBeenCalled();
      expect(s.events.editTimes).not.toHaveBeenCalled();
      expect(s.wabas.resolveActing).not.toHaveBeenCalled();
      expect(s.media.uploadSamples).not.toHaveBeenCalled();
      expect(s.repo.storeEdited).not.toHaveBeenCalled();
      expect(s.repo.storeLocalEdit).toHaveBeenCalledWith(s.db, ID, {
        spec: after,
        userId: USER,
        at: NOW,
      });
      expect(s.events.record).not.toHaveBeenCalled();
    },
  );

  it('a PENDING row’s local-only save still runs the §6 rules (Marketing with a TTL → 422 ttl.range), nothing saved', async () => {
    const s = setup({ row: metaRow(specWith(), { status: 'PENDING' }) });
    const r = await refusal(
      s.edit(specWith({ categoryHintDismissedFor: 'h:5f1c' }), 600),
    );
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('VALIDATION_FAILED');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(s.repo.storeLocalEdit).not.toHaveBeenCalled();
  });

  it('a media header’s when-sending choice alone is local; swapping its sample is not (a new example goes to Meta)', async () => {
    const before = specWith({
      header: {
        format: 'IMAGE',
        sample: IMAGE_SAMPLE,
        whenSending: 'template_file',
      },
    });
    const local = setup({ row: metaRow(before) });
    await local.edit({
      ...before,
      header: { format: 'IMAGE', sample: IMAGE_SAMPLE, whenSending: 'ask' },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(local.repo.storeLocalEdit).toHaveBeenCalledTimes(1);

    const swapped = setup({ row: metaRow(before) });
    await swapped.edit({
      ...before,
      header: {
        format: 'IMAGE',
        sample: {
          source: 'library',
          mediaItemId: 'other-item',
          url: 'https://cdn.example.test/library/other.jpg',
          name: 'other.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 412000,
        },
        whenSending: 'template_file',
      },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(swapped.repo.storeLocalEdit).not.toHaveBeenCalled();
    expect(swapped.repo.storeEdited).toHaveBeenCalledTimes(1);
  });

  it('a local-only save of a row gone meanwhile → 404 TEMPLATE_NOT_FOUND', async () => {
    const s = setup();
    s.repo.storeLocalEdit.mockResolvedValue(false);
    const r = await refusal(
      s.edit(specWith({ categoryHintDismissedFor: 'h:5f1c' })),
    );
    expect(r.status).toBe(404);
    expect(r.body.code).toBe('TEMPLATE_NOT_FOUND');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a different template type than the row’s → 422 type.pair on type, no Meta call', async () => {
    const s = setup({ row: metaRow(specWith(), { templateType: 'CAROUSEL' }) });
    const r = await refusal(s.edit(specWith({ body: { text: SUNDAY } })));
    expect(r.status).toBe(422);
    expect(r.body.details.issues).toEqual([
      {
        path: 'type',
        rule: 'type.pair',
        message: 'The template type can’t be changed after submitting.',
      },
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(s.repo.storeLocalEdit).not.toHaveBeenCalled();
  });

  // --------------------------------------------------- conditional store

  it('the status moved while Meta took the edit (a webhook): its status is kept, the edit is recorded, no status_changed', async () => {
    const s = setup();
    s.repo.storeEdited.mockResolvedValue({
      outcome: 'status_moved',
      status: 'PENDING',
    });
    const current = { id: ID, status: 'PENDING' };
    s.reads.getLanguageDetail.mockResolvedValue(current);

    await expect(s.edit(specWith({ body: { text: SUNDAY } }))).resolves.toEqual(
      { httpStatus: 200, body: current },
    );

    expect(s.events.record).toHaveBeenCalledTimes(1);
    expect(s.events.record.mock.calls[0][1]).toMatchObject({
      type: 'edited',
      fromStatus: 'APPROVED',
      toStatus: 'PENDING',
      data: { countsTowardQuota: true },
      actorUserId: USER,
    });
  });

  it('the row was deleted while Meta took the edit → no events, 404 TEMPLATE_NOT_FOUND, never a 500', async () => {
    const s = setup();
    s.repo.storeEdited.mockResolvedValue({ outcome: 'gone' });

    const r = await refusal(s.edit(specWith({ body: { text: SUNDAY } })));

    expect(r.status).toBe(404);
    expect(r.body.code).toBe('TEMPLATE_NOT_FOUND');
    expect(s.events.record).not.toHaveBeenCalled();
    expect(s.repo.setLastSubmitError).not.toHaveBeenCalled();
  });

  // ------------------------------------------------------ compile, Meta

  it('compileSpec throwing on a non-Authentication spec → neutral 422 on path spec (never the passcode copy), no Meta call', async () => {
    const compile = jest
      .spyOn(specModule, 'compileSpec')
      .mockImplementation(() => {
        throw new Error('compileSpec: unexpected');
      });
    const s = setup();

    const r = await refusal(s.edit(specWith({ body: { text: SUNDAY } })));

    expect(compile).toHaveBeenCalled();
    expect(r.status).toBe(422);
    expect(r.body.details.issues).toEqual([
      {
        path: 'spec',
        rule: 'shape',
        message:
          'This template can’t be sent to Meta as it is. Check its fields and try again.',
      },
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('Meta answers the edit 2xx { success: false } → 422 META_REJECTED_REQUEST, nothing stored, last_submit_error set', async () => {
    fetchSpy.mockImplementation(() =>
      Promise.resolve(reply({ success: false })),
    );
    const s = setup();

    const r = await refusal(s.edit(specWith({ body: { text: SUNDAY } })));

    expect(r.status).toBe(422);
    expect(r.body.code).toBe('META_REJECTED_REQUEST');
    expect(s.repo.storeEdited).not.toHaveBeenCalled();
    expect(s.events.record).not.toHaveBeenCalled();
    expect(s.repo.setLastSubmitError.mock.calls[0][2].code).toBe(
      'META_REJECTED_REQUEST',
    );
  });
});
