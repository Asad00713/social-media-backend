import type { HttpException } from '@nestjs/common';

// No request may leave this spec: the Graph client and the media service are
// mocks. Both fetches are stubbed anyway, so a stray call fails loudly.
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: jest.fn(() =>
    Promise.reject(new Error('undici fetch is stubbed in this spec')),
  ),
}));

import { fetch as undiciFetch } from 'undici';
import {
  metaGraphErrorFrom,
  metaNetworkError,
} from '../../channels/services/meta-graph';
import { whatsappWabaStates } from '../../drizzle/schema/whatsapp-template-records.schema';
import { workspace } from '../../drizzle/schema/workspace.schema';
import {
  IMAGE_SAMPLE,
  READINESS_OK,
  specWith,
} from '../lib/__fixtures__/rules.fixtures';
import { META_SUBCODES, MetaNoAnswerError } from '../lib/meta-write-error';
import * as specModule from '../spec/whatsapp-template-spec';
import { compileSpec } from '../spec/whatsapp-template-spec';
import type { TemplateSpec, VariableSpec } from '../types/template-spec.types';
import { templateError } from '../whatsapp-template-errors';
import { TemplateWritesService } from './template-writes.service';

const WS = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const WABA = '1234';
const TOKEN = 'EAAG-channel-token';
const NOW = new Date('2026-12-15T10:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

const undici = undiciFetch as unknown as jest.Mock;
let fetchSpy: jest.SpyInstance;

const variable = (key: string, sample: string): VariableSpec => ({
  component: 'BODY',
  key,
  sample,
  fillFrom: { kind: 'ask' },
});

/** A drizzle stand-in: the two reads by table, `transaction` runs its body. */
function fakeDb(o: {
  counts?: { count: number | null; limit: number | null } | null;
  timezone?: string;
}) {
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
        limit: () =>
          Promise.resolve(
            table === whatsappWabaStates
              ? o.counts
                ? [o.counts]
                : []
              : table === workspace
                ? [{ timezone: o.timezone ?? 'UTC' }]
                : [],
          ),
      };
      return chain;
    }),
  };
  return { db, tx };
}

function draftRow(spec: TemplateSpec = specWith(), over = {}) {
  return {
    id: ID,
    workspaceId: WS,
    channelId: 41,
    wabaId: WABA,
    metaTemplateId: null,
    name: 'weekend_box',
    language: 'en_US',
    status: 'DRAFT',
    draftVersion: 3,
    spec,
    ...over,
  };
}

const DETAIL = { id: ID, status: 'PENDING' };
const CURRENT = { id: ID, status: 'DRAFT', draftVersion: 4 };

function setup(
  o: {
    row?: ReturnType<typeof draftRow>;
    counts?: { count: number | null; limit: number | null } | null;
  } = {},
) {
  const { db, tx } = fakeDb({ counts: o.counts ?? null });
  const repo = {
    claimForSubmit: jest.fn().mockResolvedValue('claimed'),
    revertToDraft: jest.fn().mockResolvedValue(undefined),
    refreshClaim: jest.fn().mockResolvedValue(true),
    storeSubmitted: jest.fn().mockResolvedValue('stored'),
    findById: jest.fn().mockResolvedValue(o.row ?? draftRow()),
  };
  const reads = {
    findRowInWorkspace: jest.fn().mockResolvedValue(o.row ?? draftRow()),
    getLanguageDetail: jest
      .fn()
      .mockImplementation(() =>
        Promise.resolve(
          repo.claimForSubmit.mock.calls.length > 0 ? DETAIL : CURRENT,
        ),
      ),
  };
  const names = {
    check: jest.fn().mockResolvedValue({
      name: 'weekend_box',
      state: 'available',
      lockedUntil: null,
      taken: null,
    }),
    addLock: jest.fn().mockResolvedValue(undefined),
  };
  const wabas = {
    resolveActing: jest.fn().mockResolvedValue({
      channelId: 41,
      accessToken: TOKEN,
      phoneNumberIds: ['p1'],
    }),
  };
  const events = { record: jest.fn().mockResolvedValue(undefined) };
  const media = {
    resolveSamples: jest.fn().mockResolvedValue([]),
    uploadSamples: jest.fn().mockResolvedValue({}),
  };
  const readiness = { get: jest.fn().mockResolvedValue(READINESS_OK) };
  const graph = {
    createTemplate: jest.fn().mockResolvedValue({
      id: '546151681022936',
      status: 'PENDING',
      category: 'MARKETING',
    }),
  };
  const notifier = { notify: jest.fn().mockResolvedValue(undefined) };
  const service = new TemplateWritesService(
    db as never,
    repo as never,
    reads as never,
    names as never,
    wabas as never,
    events as never,
    media as never,
    readiness as never,
    graph as never,
    notifier as never,
  );
  const submit = (version = 3) => service.submit(WS, USER, ID, version);
  return {
    db,
    tx,
    repo,
    reads,
    names,
    wabas,
    events,
    media,
    readiness,
    graph,
    notifier,
    submit,
  };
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

const graphError = (
  httpStatus: number,
  e: { code?: number; error_subcode?: number; message?: string } = {},
) =>
  metaGraphErrorFrom(
    httpStatus,
    {
      error: {
        message: 'Invalid parameter',
        type: 'OAuthException',
        fbtrace_id: 'AbC',
        ...e,
      },
    },
    'Template create failed',
  );

beforeEach(() => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
  });
  fetchSpy = jest
    .spyOn(global, 'fetch')
    .mockRejectedValue(new Error('fetch is stubbed in this spec'));
  undici.mockClear();
});

afterEach(() => {
  jest.useRealTimers();
  fetchSpy.mockRestore();
  jest.restoreAllMocks();
  expect(undici).not.toHaveBeenCalled();
});

describe('TemplateWritesService.submit', () => {
  // ------------------------------------------------------------ success

  it('stores Meta’s answer (its category, not the requested one), records submitted, 200', async () => {
    const s = setup();
    s.graph.createTemplate.mockResolvedValue({
      id: '546151681022936',
      status: 'PENDING',
      category: 'UTILITY',
    });

    const result = await s.submit();

    expect(result).toEqual({ httpStatus: 200, body: DETAIL });
    expect(s.repo.claimForSubmit).toHaveBeenCalledWith(s.db, {
      id: ID,
      workspaceId: WS,
      draftVersion: 3,
      userId: USER,
      channelId: 41,
      requestedCategory: 'MARKETING',
      language: 'en_US',
      submittedAt: NOW,
    });
    expect(s.graph.createTemplate).toHaveBeenCalledWith(TOKEN, WABA, {
      ...compileSpec(specWith(), {}),
      name: 'weekend_box',
      language: 'en_US',
    });
    expect(s.repo.storeSubmitted).toHaveBeenCalledWith(s.tx, ID, {
      metaTemplateId: '546151681022936',
      status: 'PENDING',
      category: 'UTILITY',
      parameterFormat: 'POSITIONAL',
      ttlSeconds: null,
      spec: specWith(),
      templateType: 'DEFAULT',
    });
    // Our create body is never stored as `components` (it carries handles).
    expect(s.repo.storeSubmitted.mock.calls[0][2]).not.toHaveProperty(
      'components',
    );
    expect(s.events.record).toHaveBeenCalledWith(
      s.tx,
      expect.objectContaining({
        templateId: ID,
        workspaceId: WS,
        type: 'submitted',
        actorUserId: USER,
        createdAt: NOW,
      }),
    );
    expect(s.repo.revertToDraft).not.toHaveBeenCalled();
    expect(s.notifier.notify).not.toHaveBeenCalled();
  });

  it('commits SUBMITTING before Meta is called', async () => {
    const s = setup();
    await s.submit();
    expect(s.repo.claimForSubmit.mock.invocationCallOrder[0]).toBeLessThan(
      s.graph.createTemplate.mock.invocationCallOrder[0],
    );
    expect(s.media.uploadSamples.mock.invocationCallOrder[0]).toBeGreaterThan(
      s.repo.claimForSubmit.mock.invocationCallOrder[0],
    );
  });

  it('an en-US draft is claimed and created as en_US; the name goes as typed', async () => {
    const s = setup({ row: draftRow(specWith(), { language: 'en-US' }) });
    await s.submit();
    expect(s.repo.claimForSubmit.mock.calls[0][1].language).toBe('en_US');
    expect(s.names.check).toHaveBeenCalledWith(WS, {
      wabaId: WABA,
      name: 'weekend_box',
      language: 'en_US',
      excludeId: ID,
    });
    expect(s.graph.createTemplate.mock.calls[0][2]).toMatchObject({
      name: 'weekend_box',
      language: 'en_US',
    });
  });

  it('APPROVED from Meta (unchanged library text) goes to the repository, which sets first_approved_at, and rings after the commit', async () => {
    const s = setup();
    s.graph.createTemplate.mockResolvedValue({
      id: '546151681022936',
      status: 'APPROVED',
      category: 'MARKETING',
    });

    await s.submit();

    expect(s.repo.storeSubmitted.mock.calls[0][2].status).toBe('APPROVED');
    expect(s.events.record).toHaveBeenCalledWith(
      s.tx,
      expect.objectContaining({
        type: 'status_changed',
        fromStatus: 'SUBMITTING',
        toStatus: 'APPROVED',
        actorUserId: null,
      }),
    );
    expect(s.notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({ id: ID }),
      'APPROVED',
    );
    expect(s.notifier.notify.mock.invocationCallOrder[0]).toBeGreaterThan(
      s.db.transaction.mock.invocationCallOrder[0],
    );
  });

  it('a row a sync already adopted is accepted: no failure, no revert, no second status event', async () => {
    const s = setup();
    s.repo.storeSubmitted.mockResolvedValue('adopted');

    await expect(s.submit()).resolves.toEqual({
      httpStatus: 200,
      body: DETAIL,
    });
    expect(s.repo.revertToDraft).not.toHaveBeenCalled();
    expect(s.events.record).toHaveBeenCalledTimes(1);
    expect(s.events.record.mock.calls[0][1].type).toBe('submitted');
    expect(s.notifier.notify).not.toHaveBeenCalled();
  });

  it('a Utility template with a TTL sends and stores it', async () => {
    const spec = specWith({ category: 'UTILITY', ttlSeconds: 3600 });
    const s = setup({ row: draftRow(spec) });
    await s.submit();
    expect(
      s.graph.createTemplate.mock.calls[0][2].message_send_ttl_seconds,
    ).toBe(3600);
    expect(s.repo.storeSubmitted.mock.calls[0][2].ttlSeconds).toBe(3600);
  });

  // ------------------------------------------------- refused before Meta

  it('version mismatch → 409 DRAFT_CHANGED with details.current; nothing claimed, Meta never called', async () => {
    const s = setup();
    const { status, body } = await refusal(s.submit(2));
    expect(status).toBe(409);
    expect(body).toEqual({
      statusCode: 409,
      code: 'DRAFT_CHANGED',
      message: 'Someone else changed this draft. Reload to see their version.',
      details: { current: CURRENT },
    });
    expect(s.reads.getLanguageDetail).toHaveBeenCalledWith(WS, ID, {
      canManage: true,
    });
    expect(s.repo.claimForSubmit).not.toHaveBeenCalled();
    expect(s.graph.createTemplate).not.toHaveBeenCalled();
  });

  it('a PENDING row → 409 NOT_A_DRAFT; Meta never called', async () => {
    const s = setup({ row: draftRow(specWith(), { status: 'PENDING' }) });
    const { status, body } = await refusal(s.submit());
    expect(status).toBe(409);
    expect(body.code).toBe('NOT_A_DRAFT');
    expect(s.repo.claimForSubmit).not.toHaveBeenCalled();
    expect(s.graph.createTemplate).not.toHaveBeenCalled();
  });

  it('C1b → 422 VALIDATION_FAILED with every issue, in §6 order; no claim', async () => {
    const spec = specWith({
      body: { text: '{{1}} box is back {{2}}' },
      variables: [variable('1', ''), variable('2', '')],
    });
    const s = setup({ row: draftRow(spec) });
    const { status, body } = await refusal(s.submit());
    expect(status).toBe(422);
    expect(body.code).toBe('VALIDATION_FAILED');
    expect(body.details.issues.map((i: { rule: string }) => i.rule)).toEqual([
      'samples.all',
      'body.edges',
      'body.density',
    ]);
    expect(s.repo.claimForSubmit).not.toHaveBeenCalled();
  });

  it('a spec that fails the shape check is 422 once (type.pair not repeated by the §6 rules)', async () => {
    const spec = specWith({ category: 'AUTHENTICATION', type: 'DEFAULT' });
    const s = setup({ row: draftRow(spec) });
    const { status, body } = await refusal(s.submit());
    expect(status).toBe(422);
    const rules = body.details.issues.map((i: { rule: string }) => i.rule);
    expect(rules.filter((r: string) => r === 'type.pair')).toHaveLength(1);
    expect(s.repo.claimForSubmit).not.toHaveBeenCalled();
  });

  it('Authentication with otp null is 422 VALIDATION_FAILED, never a 500; no claim', async () => {
    const spec = specWith({
      category: 'AUTHENTICATION',
      type: 'OTP',
      body: { text: '' },
      otp: null,
      ttlSeconds: 600,
    });
    const s = setup({ row: draftRow(spec) });
    const { status, body } = await refusal(s.submit());
    expect(status).toBe(422);
    expect(body.code).toBe('VALIDATION_FAILED');
    expect(s.repo.claimForSubmit).not.toHaveBeenCalled();
  });

  it('readiness is read only for the types that need it', async () => {
    const s = setup();
    await s.submit();
    expect(s.readiness.get).not.toHaveBeenCalled();

    const flow = setup({
      row: draftRow(specWith({ category: 'UTILITY', type: 'FLOW' })),
    });
    await flow.submit().catch(() => undefined);
    expect(flow.readiness.get).toHaveBeenCalledWith(WS, WABA);
  });

  it('name locked → 409 NAME_LOCKED with the date and lockedUntil; no claim', async () => {
    const s = setup();
    s.names.check.mockResolvedValue({
      name: 'weekend_box',
      state: 'locked',
      lockedUntil: '2027-01-10T12:00:00.000Z',
      taken: null,
    });
    const { status, body } = await refusal(s.submit());
    expect(status).toBe(409);
    expect(body).toEqual({
      statusCode: 409,
      code: 'NAME_LOCKED',
      message:
        'weekend_box was deleted recently. Meta keeps the name locked until Jan 10.',
      details: { lockedUntil: '2027-01-10T12:00:00.000Z' },
    });
    expect(s.repo.claimForSubmit).not.toHaveBeenCalled();
  });

  it('name taken → 409 NAME_TAKEN { groupKey: "1234:weekend_box" }; no claim', async () => {
    const s = setup();
    s.names.check.mockResolvedValue({
      name: 'weekend_box',
      state: 'taken',
      lockedUntil: null,
      taken: { groupKey: '1234:weekend_box', languages: ['en_US'] },
    });
    const { status, body } = await refusal(s.submit());
    expect(status).toBe(409);
    expect(body).toEqual({
      statusCode: 409,
      code: 'NAME_TAKEN',
      message: 'weekend_box already exists. Add a language to it instead.',
      details: { groupKey: '1234:weekend_box' },
    });
    expect(s.repo.claimForSubmit).not.toHaveBeenCalled();
  });

  it('name invalid → 422 VALIDATION_FAILED, rule name.pattern', async () => {
    const s = setup();
    s.names.check.mockResolvedValue({
      name: '',
      state: 'invalid',
      lockedUntil: null,
      taken: null,
    });
    const { status, body } = await refusal(s.submit());
    expect(status).toBe(422);
    expect(body.details.issues).toEqual([
      {
        path: 'name',
        rule: 'name.pattern',
        message: 'Use lowercase letters, numbers and _ only.',
      },
    ]);
  });

  it('a missing header sample is 422 before any claim or Meta call', async () => {
    const spec = specWith({
      header: { format: 'IMAGE', sample: IMAGE_SAMPLE, whenSending: 'ask' },
    });
    const s = setup({ row: draftRow(spec) });
    s.media.resolveSamples.mockRejectedValue(
      templateError('VALIDATION_FAILED', {
        details: {
          issues: [
            {
              path: 'header.sample',
              rule: 'header.sample',
              message: 'The file was refused.',
            },
          ],
        },
      }),
    );
    const { status } = await refusal(s.submit());
    expect(status).toBe(422);
    expect(s.media.resolveSamples).toHaveBeenCalledWith(WS, spec);
    expect(s.repo.claimForSubmit).not.toHaveBeenCalled();
    expect(s.media.uploadSamples).not.toHaveBeenCalled();
  });

  it('count 250 / limit 250 → 409 TEMPLATE_LIMIT_REACHED with the counts', async () => {
    const s = setup({ counts: { count: 250, limit: 250 } });
    const { status, body } = await refusal(s.submit());
    expect(status).toBe(409);
    expect(body).toEqual({
      statusCode: 409,
      code: 'TEMPLATE_LIMIT_REACHED',
      message:
        'This account has 250 of 250 templates, Meta’s limit. Delete some to add more.',
      details: { count: 250, limit: 250 },
    });
    expect(s.repo.claimForSubmit).not.toHaveBeenCalled();
  });

  it('an unknown count or limit never blocks', async () => {
    const s = setup({ counts: { count: 250, limit: null } });
    await expect(s.submit()).resolves.toMatchObject({ httpStatus: 200 });
  });

  it('claim name_taken (a race) → 409 NAME_TAKEN; Meta never called', async () => {
    const s = setup();
    s.repo.claimForSubmit.mockResolvedValue('name_taken');
    const { status, body } = await refusal(s.submit());
    expect(status).toBe(409);
    expect(body.code).toBe('NAME_TAKEN');
    expect(body.details).toEqual({ groupKey: '1234:weekend_box' });
    expect(s.media.uploadSamples).not.toHaveBeenCalled();
    expect(s.graph.createTemplate).not.toHaveBeenCalled();
  });

  it('claim version_mismatch (a save in between) → 409 DRAFT_CHANGED', async () => {
    const s = setup();
    s.repo.claimForSubmit.mockResolvedValue('version_mismatch');
    const { body } = await refusal(s.submit());
    expect(body.code).toBe('DRAFT_CHANGED');
    expect(s.graph.createTemplate).not.toHaveBeenCalled();
  });

  // ------------------------------------------------- after the claim

  it('upload failure → 502 HEADER_UPLOAD_FAILED, reverted, no create', async () => {
    const s = setup();
    s.media.uploadSamples.mockRejectedValue(
      templateError('HEADER_UPLOAD_FAILED'),
    );
    const { status, body } = await refusal(s.submit());
    expect(status).toBe(502);
    expect(body.code).toBe('HEADER_UPLOAD_FAILED');
    expect(s.repo.revertToDraft).toHaveBeenCalledWith(s.tx, ID, {
      code: 'HEADER_UPLOAD_FAILED',
      message:
        'We couldn’t send the sample file to Meta. Try again, or pick another file.',
      metaCode: null,
      metaSubcode: null,
      at: NOW.toISOString(),
    });
    expect(s.graph.createTemplate).not.toHaveBeenCalled();
  });

  it('the claim’s clock restarts after the uploads and just before Meta is asked', async () => {
    const s = setup();
    await s.submit();
    expect(s.repo.refreshClaim).toHaveBeenCalledWith(s.db, ID, NOW);
    expect(s.repo.refreshClaim.mock.invocationCallOrder[0]).toBeGreaterThan(
      s.media.uploadSamples.mock.invocationCallOrder[0],
    );
    expect(s.repo.refreshClaim.mock.invocationCallOrder[0]).toBeLessThan(
      s.graph.createTemplate.mock.invocationCallOrder[0],
    );
  });

  it('a row a sync reverted while the samples uploaded: createTemplate is never called, 503 META_UNAVAILABLE, nothing stored', async () => {
    const s = setup();
    s.repo.refreshClaim.mockResolvedValue(false);
    s.repo.findById.mockResolvedValue(
      draftRow(specWith(), { draftVersion: 4 }),
    );

    const { status, body } = await refusal(s.submit());

    expect(status).toBe(503);
    expect(body.code).toBe('META_UNAVAILABLE');
    expect(s.graph.createTemplate).not.toHaveBeenCalled();
    expect(s.repo.storeSubmitted).not.toHaveBeenCalled();
    expect(s.notifier.notify).not.toHaveBeenCalled();
  });

  it('a row deleted while the samples uploaded: createTemplate is never called, 404 TEMPLATE_NOT_FOUND', async () => {
    const s = setup();
    s.repo.refreshClaim.mockResolvedValue(false);
    s.repo.findById.mockResolvedValue(null);

    const { status, body } = await refusal(s.submit());

    expect(status).toBe(404);
    expect(body.code).toBe('TEMPLATE_NOT_FOUND');
    expect(s.graph.createTemplate).not.toHaveBeenCalled();
  });

  it('Meta 400 100/2388024 → 409 NAME_TAKEN, reverted with the subcode', async () => {
    const s = setup();
    s.graph.createTemplate.mockRejectedValue(
      graphError(400, { code: 100, error_subcode: 2388024 }),
    );
    const { status, body } = await refusal(s.submit());
    expect(status).toBe(409);
    expect(body).toEqual({
      statusCode: 409,
      code: 'NAME_TAKEN',
      message: 'weekend_box already exists. Add a language to it instead.',
      details: { groupKey: '1234:weekend_box' },
    });
    const [, , lastSubmitError] = s.repo.revertToDraft.mock.calls[0];
    expect(lastSubmitError).toMatchObject({
      code: 'NAME_TAKEN',
      metaCode: 100,
      metaSubcode: 2388024,
    });
    expect(s.names.addLock).not.toHaveBeenCalled();
    expect(s.repo.storeSubmitted).not.toHaveBeenCalled();
  });

  it('Meta 400 with any other subcode → 422 META_REJECTED_REQUEST in Meta’s words, reverted', async () => {
    const s = setup();
    s.graph.createTemplate.mockRejectedValue(
      metaGraphErrorFrom(
        400,
        {
          error: {
            code: 100,
            error_subcode: 2388299,
            message: 'Invalid parameter',
            error_user_msg: 'Variables can’t be at the start or end.',
          },
        },
        'x',
      ),
    );
    const { status, body } = await refusal(s.submit());
    expect(status).toBe(422);
    expect(body.message).toBe(
      'Meta didn’t accept this template: Variables can’t be at the start or end.',
    );
    expect(s.repo.revertToDraft.mock.calls[0][2].code).toBe(
      'META_REJECTED_REQUEST',
    );
  });

  it('the NAME_LOCKED mapping inserts a meta_refused lock for 30 days and says until when', async () => {
    jest.replaceProperty(META_SUBCODES, 'NAME_LOCKED', 999 as never);
    const s = setup();
    s.graph.createTemplate.mockRejectedValue(
      graphError(400, { code: 100, error_subcode: 999 }),
    );
    const { status, body } = await refusal(s.submit());
    const lockedUntil = new Date(NOW.getTime() + 30 * DAY_MS);
    expect(status).toBe(409);
    expect(body).toEqual({
      statusCode: 409,
      code: 'NAME_LOCKED',
      message:
        'weekend_box was deleted recently. Meta keeps the name locked until Jan 14.',
      details: { lockedUntil: lockedUntil.toISOString() },
    });
    expect(s.names.addLock).toHaveBeenCalledWith(s.tx, {
      wabaId: WABA,
      name: 'weekend_box',
      language: 'en_US',
      lockedUntil,
      source: 'meta_refused',
    });
    expect(s.repo.revertToDraft.mock.calls[0][2].code).toBe('NAME_LOCKED');
  });

  it('the TEMPLATE_CAP mapping rebuilds the counts the last sync saw', async () => {
    jest.replaceProperty(META_SUBCODES, 'TEMPLATE_CAP', 888 as never);
    const s = setup({ counts: { count: 249, limit: 250 } });
    s.graph.createTemplate.mockRejectedValue(
      graphError(400, { code: 100, error_subcode: 888 }),
    );
    const { body } = await refusal(s.submit());
    expect(body).toEqual({
      statusCode: 409,
      code: 'TEMPLATE_LIMIT_REACHED',
      message:
        'This account has 249 of 250 templates, Meta’s limit. Delete some to add more.',
      details: { count: 249, limit: 250 },
    });
  });

  it('Meta 190 → 409 META_TOKEN_INVALID and reverted', async () => {
    const s = setup();
    s.graph.createTemplate.mockRejectedValue(graphError(401, { code: 190 }));
    const { status, body } = await refusal(s.submit());
    expect(status).toBe(409);
    expect(body.code).toBe('META_TOKEN_INVALID');
    expect(s.repo.revertToDraft).toHaveBeenCalled();
  });

  it('create rejecting with MetaNoAnswerError → 202 { status: SUBMITTING }, no revert', async () => {
    const s = setup();
    s.graph.createTemplate.mockRejectedValue(
      new MetaNoAnswerError('Template create: timed out'),
    );
    await expect(s.submit()).resolves.toEqual({
      httpStatus: 202,
      body: { status: 'SUBMITTING' },
    });
    expect(s.repo.revertToDraft).not.toHaveBeenCalled();
    expect(s.repo.storeSubmitted).not.toHaveBeenCalled();
    // History keeps "Submitted by": the submitter, at the claim's moment.
    expect(s.events.record).toHaveBeenCalledTimes(1);
    expect(s.events.record).toHaveBeenCalledWith(s.db, {
      templateId: ID,
      workspaceId: WS,
      type: 'submitted',
      fromStatus: 'DRAFT',
      toStatus: 'SUBMITTING',
      data: { requestedCategory: 'MARKETING' },
      actorUserId: USER,
      createdAt: NOW,
    });
  });

  it('the 202 path still answers 202 when the submitted event cannot be written', async () => {
    const s = setup();
    s.graph.createTemplate.mockRejectedValue(
      new MetaNoAnswerError('Template create: timed out'),
    );
    s.events.record.mockRejectedValue(new Error('connection reset'));
    await expect(s.submit()).resolves.toEqual({
      httpStatus: 202,
      body: { status: 'SUBMITTING' },
    });
  });

  it.each([
    ['HTTP 500', () => graphError(500, { code: 2 })],
    ['code 1', () => graphError(400, { code: 1 })],
    ['a dropped connection', () => metaNetworkError(new TypeError('x'))],
  ])(
    'Meta unavailable (%s) leaves SUBMITTING for the sync → 202, no revert (controller ruling)',
    async (_label, error) => {
      const s = setup();
      s.graph.createTemplate.mockRejectedValue(error());
      await expect(s.submit()).resolves.toEqual({
        httpStatus: 202,
        body: { status: 'SUBMITTING' },
      });
      expect(s.repo.revertToDraft).not.toHaveBeenCalled();
      expect(s.events.record).toHaveBeenCalledWith(
        s.db,
        expect.objectContaining({
          type: 'submitted',
          actorUserId: USER,
          createdAt: NOW,
        }),
      );
    },
  );

  it('compileSpec throwing on a non-Authentication spec → neutral 422 on path spec, reverted; never the passcode copy', async () => {
    jest.spyOn(specModule, 'compileSpec').mockImplementation(() => {
      throw new Error('compileSpec: unexpected');
    });
    const s = setup();

    const { status, body } = await refusal(s.submit());

    expect(status).toBe(422);
    expect(body.details.issues).toEqual([
      {
        path: 'spec',
        rule: 'shape',
        message:
          'This template can’t be sent to Meta as it is. Check its fields and try again.',
      },
    ]);
    expect(s.graph.createTemplate).not.toHaveBeenCalled();
    expect(s.repo.revertToDraft).toHaveBeenCalledWith(
      s.tx,
      ID,
      expect.objectContaining({ code: 'VALIDATION_FAILED' }),
    );
  });

  it('samples are resolved once: the upload after the claim gets what was resolved before it', async () => {
    const spec = specWith({
      header: { format: 'IMAGE', sample: IMAGE_SAMPLE, whenSending: 'ask' },
    });
    const s = setup({ row: draftRow(spec) });
    const resolved = [
      { slot: { path: 'header.sample' }, sample: { kind: 'r2' } },
    ];
    s.media.resolveSamples.mockResolvedValue(resolved);

    await s.submit();

    expect(s.media.resolveSamples).toHaveBeenCalledTimes(1);
    expect(s.media.uploadSamples).toHaveBeenCalledWith({
      workspaceId: WS,
      wabaId: WABA,
      accessToken: TOKEN,
      spec,
      resolved,
    });
  });

  it('handles are never stored', async () => {
    const spec = specWith({
      header: { format: 'IMAGE', sample: IMAGE_SAMPLE, whenSending: 'ask' },
    });
    const s = setup({ row: draftRow(spec) });
    s.media.uploadSamples.mockResolvedValue({ header: '4::aW1hZ2U=' });

    await s.submit();

    expect(s.graph.createTemplate.mock.calls[0][2]).toEqual(
      expect.objectContaining({
        components: expect.arrayContaining([
          expect.objectContaining({
            type: 'HEADER',
            example: { header_handle: ['4::aW1hZ2U='] },
          }),
        ]),
      }),
    );
    expect(JSON.stringify(s.repo.storeSubmitted.mock.calls)).not.toContain(
      '4::aW1hZ2U=',
    );
    expect(JSON.stringify(s.events.record.mock.calls)).not.toContain(
      '4::aW1hZ2U=',
    );
  });

  it('never reaches the network', async () => {
    const s = setup();
    await s.submit();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
