import { HttpException, NotFoundException } from '@nestjs/common';
import type { ToolContext } from '../maestro.types';
import { gateTools, policyOf } from './capability-gate';
import { isConfirmCard, type ConfirmCard } from './confirm';
import { policyFor } from './tool-policy';
import {
  TEMPLATE_DRAFT_CHANGED,
  createWhatsAppTemplateTools,
} from './whatsapp-templates.tools';

const WS = 'ws1';
const FOREIGN = 'template-of-another-workspace';

function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    userId: 'u1',
    workspaceId: WS,
    role: 'ADMIN',
    turn: { tainted: false },
    ...over,
  };
}

function row(over: Record<string, unknown> = {}) {
  return {
    id: 't1',
    workspaceId: WS,
    wabaId: 'waba1',
    name: 'order_update',
    title: 'Order update',
    language: 'en_US',
    status: 'APPROVED',
    draftVersion: 4,
    spec: null,
    ...over,
  };
}

function makeDeps(rows: Record<string, ReturnType<typeof row>> = {}) {
  const byId: Record<string, ReturnType<typeof row>> = {
    t1: row(),
    t2: row({
      id: 't2',
      name: 'welcome',
      status: 'DRAFT',
      draftVersion: 2,
      spec: {
        version: 1,
        category: 'UTILITY',
        type: 'DEFAULT',
        parameterFormat: 'POSITIONAL',
        header: null,
        body: { text: 'Hi {{1}}' },
        footer: null,
        buttons: [],
        variables: [
          {
            component: 'BODY',
            key: '1',
            sample: 'Sara',
            fillFrom: { kind: 'contact.first_name' },
          },
        ],
        carousel: null,
        catalog: null,
        callPermission: false,
        otp: null,
        ttlSeconds: null,
        categoryHintDismissedFor: null,
      },
    }),
    ...rows,
  };
  return {
    templateReads: {
      listAccounts: jest.fn(async () => ({
        accounts: [
          {
            wabaId: 'waba1',
            name: 'Brand',
            templateCount: 2,
            templateLimit: 250,
            numbers: [
              { channelId: 31, displayPhoneNumber: '+1 555', label: 'Support' },
            ],
            sync: { lastSyncedAt: null, error: null },
          },
        ],
      })),
      listGroups: jest.fn(async () => ({
        wabaId: 'waba1',
        groups: [],
        counts: {},
        sync: { lastSyncedAt: null, error: null, stale: false },
      })),
      getGroup: jest.fn(),
      findRowInWorkspace: jest.fn(async (ws: string, id: string) => {
        if (ws !== WS || !byId[id])
          throw new NotFoundException('Template not found');
        return byId[id];
      }),
    },
    templateSync: { syncWorkspace: jest.fn(async () => ({ synced: 3 })) },
    templateDrafts: {
      create: jest.fn(
        async (_ws: string, _u: string, dto: { spec: object }) => ({
          id: 't9',
          language: 'en_US',
          uiStatus: 'draft',
          draftVersion: 0,
          spec: dto.spec,
        }),
      ),
      update: jest.fn(async () => ({
        draftVersion: 3,
        lastEditedAt: '2026-12-24T10:00:00.000Z',
      })),
    },
    templateWrites: {
      submit: jest.fn(async () => ({
        httpStatus: 200,
        body: { uiStatus: 'in_review' },
      })),
    },
    templateGroupOps: { delete: jest.fn(async () => undefined) },
    templateTestSend: { send: jest.fn(async () => ({ messageId: 'wamid.1' })) },
  };
}
type Deps = ReturnType<typeof makeDeps>;

function gated(
  d: Deps,
  opts: { allowed?: string[]; confirmBeforeSend?: boolean } = {},
) {
  const allowed = opts.allowed ?? [
    'inbox:view',
    'inbox:reply',
    'channels:manage',
  ];
  const tools = gateTools(createWhatsAppTemplateTools(d as never), {
    access: {
      assertCan: jest.fn(async (_w: string, _u: string, cap: string) => {
        if (!allowed.includes(cap)) throw new NotFoundException('no');
      }),
    } as never,
    confirmBeforeSend: opts.confirmBeforeSend ?? true,
  });
  return (args: Record<string, unknown>, c = ctx()) =>
    tools[0].handler(args, c);
}

function card(result: unknown): ConfirmCard {
  expect(isConfirmCard(result)).toBe(true);
  return result as ConfirmCard;
}

const SEND_TEST = {
  action: 'send_test',
  templateId: 't1',
  to: '+15551234567',
  variables: [{ component: 'BODY', key: '1', value: 'Sara' }],
};

describe('whatsapp_templates policies', () => {
  const [tool] = createWhatsAppTemplateTools(makeDeps() as never);
  const p = (action: string) => policyFor(policyOf(tool)!, { action });

  it.each([
    ['accounts', 'inbox:view', 'R0'],
    ['list', 'inbox:view', 'R0'],
    ['get', 'inbox:view', 'R0'],
    ['sync', 'inbox:reply', 'R1'],
    ['create_draft', 'channels:manage', 'R1'],
    ['edit_draft', 'channels:manage', 'R1'],
    ['submit', 'channels:manage', 'R2'],
    ['delete', 'channels:manage', 'R2'],
    ['send_test', 'inbox:reply', 'R2'],
  ])('%s needs %s at %s, as its REST route', (action, access, risk) => {
    expect([p(action).access, p(action).risk]).toEqual([access, risk]);
  });

  it('every action is behind the Inbox plan feature and the WhatsApp launch', () => {
    for (const action of [
      'accounts',
      'list',
      'get',
      'sync',
      'create_draft',
      'edit_draft',
      'submit',
      'delete',
      'send_test',
    ]) {
      expect(p(action).features).toEqual(
        expect.arrayContaining([{ plan: 'inbox:use' }, { launch: 'whatsapp' }]),
      );
    }
  });

  it('submit follows the confirm setting; delete and send_test always confirm, web only', () => {
    expect(p('submit').alwaysConfirm).not.toBe(true);
    for (const action of ['delete', 'send_test', 'unknown']) {
      expect(p(action)).toMatchObject({
        risk: 'R2',
        alwaysConfirm: true,
        bridge: 'web-only',
      });
    }
  });
});

describe('whatsapp_templates send_test', () => {
  it('does nothing until the server approves, even with confirm off', async () => {
    const d = makeDeps();
    const run = gated(d, { confirmBeforeSend: false });
    const c = card(await run(SEND_TEST));
    expect(d.templateTestSend.send).not.toHaveBeenCalled();
    expect(c.alwaysConfirm).toBe(true);
    expect(c.approval).toBe('web-only');
    const text = c.questions[0].question;
    expect(text).toContain('order_update');
    expect(text).toContain('+15551234567');
    expect(text).toMatch(/charges/);
  });

  it('a model-passed confirmed:true does not send', async () => {
    const d = makeDeps();
    const run = gated(d, { confirmBeforeSend: false });
    card(await run({ ...SEND_TEST, confirmed: true }));
    expect(d.templateTestSend.send).not.toHaveBeenCalled();
  });

  it('sends once approved, from the account’s only number', async () => {
    const d = makeDeps();
    const run = gated(d);
    await run(SEND_TEST, ctx({ approved: true }));
    expect(d.templateTestSend.send).toHaveBeenCalledWith(WS, 'u1', 't1', {
      channelId: 31,
      to: '+15551234567',
      values: { variables: SEND_TEST.variables },
    });
  });

  it('refuses a template of another workspace before any card', async () => {
    const d = makeDeps();
    const run = gated(d);
    await expect(run({ ...SEND_TEST, templateId: FOREIGN })).rejects.toThrow(
      /not found/,
    );
    await expect(
      run({ ...SEND_TEST, templateId: FOREIGN }, ctx({ approved: true })),
    ).rejects.toThrow(/not found/);
    expect(d.templateTestSend.send).not.toHaveBeenCalled();
  });

  it('refuses a number that is not on the template’s account', async () => {
    const d = makeDeps();
    const run = gated(d);
    await expect(
      run({ ...SEND_TEST, channelId: 99 }, ctx({ approved: true })),
    ).rejects.toThrow(/not on this template/);
    expect(d.templateTestSend.send).not.toHaveBeenCalled();
  });

  it('a draft cannot be sent: refused before a card', async () => {
    const d = makeDeps();
    const run = gated(d);
    await expect(run({ ...SEND_TEST, templateId: 't2' })).rejects.toThrow(
      /not approved/,
    );
  });

  it('a member without inbox:reply cannot send, even released', async () => {
    const d = makeDeps();
    const run = gated(d, { allowed: ['inbox:view'] });
    await expect(run(SEND_TEST, ctx({ approved: true }))).rejects.toThrow(
      /role/,
    );
    expect(d.templateTestSend.send).not.toHaveBeenCalled();
  });
});

describe('whatsapp_templates submit', () => {
  it('the card pins the draft version it showed', async () => {
    const d = makeDeps();
    const run = gated(d);
    const c = card(await run({ action: 'submit', templateId: 't2' }));
    expect(c.pendingAction?.args).toMatchObject({
      templateId: 't2',
      seenDraftVersion: 2,
    });
    expect(d.templateWrites.submit).not.toHaveBeenCalled();
  });

  it('a released card whose draft was saved again is refused', async () => {
    const d = makeDeps();
    const run = gated(d);
    await expect(
      run(
        { action: 'submit', templateId: 't2', seenDraftVersion: 1 },
        ctx({ approved: true }),
      ),
    ).rejects.toThrow(TEMPLATE_DRAFT_CHANGED);
    expect(d.templateWrites.submit).not.toHaveBeenCalled();
  });

  it('a model-set seenDraftVersion is stripped: with confirm off the current version is submitted', async () => {
    const d = makeDeps();
    const run = gated(d, { confirmBeforeSend: false });
    await run({ action: 'submit', templateId: 't2', seenDraftVersion: 1 });
    expect(d.templateWrites.submit).toHaveBeenCalledWith(WS, 'u1', 't2', 2);
  });

  it('refuses a template that is not a draft before a card', async () => {
    const d = makeDeps();
    const run = gated(d);
    await expect(run({ action: 'submit', templateId: 't1' })).rejects.toThrow(
      /not a draft/,
    );
  });
});

describe('whatsapp_templates delete', () => {
  it('cards with confirm off and deletes nothing', async () => {
    const d = makeDeps();
    const run = gated(d, { confirmBeforeSend: false });
    const c = card(
      await run({ action: 'delete', templateId: 't1', scope: 'all' }),
    );
    expect(d.templateGroupOps.delete).not.toHaveBeenCalled();
    expect(c.questions[0].question).toContain('every language');
  });

  it('refuses another workspace’s template, card or release', async () => {
    const d = makeDeps();
    const run = gated(d);
    await expect(
      run({ action: 'delete', templateId: FOREIGN }),
    ).rejects.toThrow(/not found/);
    expect(d.templateGroupOps.delete).not.toHaveBeenCalled();
  });

  it('released: deletes one language by default', async () => {
    const d = makeDeps();
    const run = gated(d);
    await run({ action: 'delete', templateId: 't1' }, ctx({ approved: true }));
    expect(d.templateGroupOps.delete).toHaveBeenCalledWith(
      WS,
      't1',
      'language',
    );
  });
});

describe('whatsapp_templates drafts', () => {
  it('create_draft builds a text spec with a variable per placeholder', async () => {
    const d = makeDeps();
    const run = gated(d);
    await run({
      action: 'create_draft',
      title: 'Shipping',
      name: 'shipping_update',
      language: 'en_US',
      category: 'UTILITY',
      body: 'Hi {{1}}, order {{2}} has shipped.',
      samples: { '1': 'Sara', '2': 'A-100' },
    });
    const [ws, user, dto] = d.templateDrafts.create.mock
      .calls[0] as unknown as [
      string,
      string,
      {
        wabaId: string;
        spec: {
          type: string;
          body: { text: string };
          variables: { key: string; sample: string }[];
        };
      },
    ];
    expect([ws, user, dto.wabaId]).toEqual([WS, 'u1', 'waba1']);
    expect(dto.spec.type).toBe('DEFAULT');
    expect(dto.spec.body.text).toBe('Hi {{1}}, order {{2}} has shipped.');
    expect(dto.spec.variables.map((v) => [v.key, v.sample])).toEqual([
      ['1', 'Sara'],
      ['2', 'A-100'],
    ]);
  });

  it('edit_draft sends the stored version and keeps a variable’s fill rule', async () => {
    const d = makeDeps();
    const run = gated(d);
    await run({
      action: 'edit_draft',
      templateId: 't2',
      body: 'Hello {{1}}!',
    });
    const [, , id, dto] = d.templateDrafts.update.mock.calls[0] as unknown as [
      string,
      string,
      string,
      {
        draftVersion: number;
        spec: { variables: { fillFrom: { kind: string } }[] };
      },
    ];
    expect(id).toBe('t2');
    expect(dto.draftVersion).toBe(2);
    expect(dto.spec.variables[0].fillFrom).toEqual({
      kind: 'contact.first_name',
    });
  });

  it('edit_draft refuses a template that is not a draft', async () => {
    const d = makeDeps();
    const run = gated(d);
    await expect(
      run({ action: 'edit_draft', templateId: 't1', body: 'x' }),
    ).rejects.toThrow(/not a draft/);
    expect(d.templateDrafts.update).not.toHaveBeenCalled();
  });

  it('spells out validation issues the service reports', async () => {
    const d = makeDeps();
    d.templateDrafts.create.mockRejectedValue(
      new HttpException(
        {
          code: 'VALIDATION_FAILED',
          message: 'Check the template',
          details: { issues: [{ path: 'name', message: 'Use lowercase.' }] },
        },
        422,
      ),
    );
    const run = gated(d);
    await expect(
      run({
        action: 'create_draft',
        name: 'Bad Name',
        language: 'en_US',
        body: 'x',
      }),
    ).rejects.toThrow(/name: Use lowercase/);
  });

  it('a guest (inbox:view only) cannot create drafts', async () => {
    const d = makeDeps();
    const run = gated(d, { allowed: ['inbox:view'] });
    await expect(
      run({ action: 'create_draft', language: 'en_US', body: 'x' }),
    ).rejects.toThrow(/role/);
    expect(d.templateDrafts.create).not.toHaveBeenCalled();
  });
});
