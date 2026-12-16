import { Logger } from '@nestjs/common';
import { getTableName } from 'drizzle-orm';
import type { WhatsAppMessageTemplate } from '../drizzle/schema/whatsapp-templates.schema';
import { TemplateNotifyService } from './template-notify.service';

// Nothing here reaches the network. Both fetches are stubbed anyway so a stray
// import that tries fails loudly instead of calling out.
const mockUndiciCalls = { n: 0 };
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: () => {
    mockUndiciCalls.n++;
    return Promise.reject(new Error('undici fetch is stubbed in this spec'));
  },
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

type Rows = Array<Record<string, unknown>>;

/** A select chain answering with the next queued rows for the `.from()` table. */
function stubDb(queues: Record<string, Rows[]>) {
  const asked: string[] = [];
  const select = jest.fn(() => {
    let table = '';
    const chain: Record<string, unknown> = {};
    for (const m of ['from', 'where', 'orderBy', 'limit']) {
      chain[m] = (arg?: unknown) => {
        if (m === 'from') table = getTableName(arg as never);
        return chain;
      };
    }
    chain.then = (
      resolve: (v: Rows) => unknown,
      reject: (e: unknown) => unknown,
    ) => {
      asked.push(table);
      const next = queues[table]?.shift();
      return next === undefined
        ? reject(new Error(`unexpected query on ${table}`))
        : resolve(next);
    };
    return chain;
  });
  return { db: { select }, asked };
}

const WORKSPACE = 'workspace';
const INVITES = 'workspace_invitations';
const TEMPLATES = 'whatsapp_message_templates';

/** By default the owner is 'own' and 'u' is an accepted member; a case
 *  overrides either queue. */
function build(queues: Record<string, Rows[]> = {}) {
  const { db, asked } = stubDb({
    [WORKSPACE]: [[{ ownerId: 'own' }]],
    [INVITES]: [[{ userId: 'u' }]],
    ...queues,
  });
  const emitter = {
    whatsappTemplateUpdate: jest.fn().mockResolvedValue({ id: 'n1' }),
  };
  const service = new TemplateNotifyService(db as never, emitter as never);
  const sent = () =>
    emitter.whatsappTemplateUpdate.mock.calls[0] as [
      string,
      string,
      string,
      {
        priority: string;
        actionUrl: string;
        metadata: Record<string, unknown>;
      },
    ];
  return { service, emitter, asked, sent };
}

function row(over: Partial<WhatsAppMessageTemplate> = {}) {
  return {
    id: 'row1',
    workspaceId: 'ws',
    channelId: 'c1',
    wabaId: 'waba1',
    name: 'weekend_box',
    language: 'en_US',
    category: 'UTILITY',
    status: 'APPROVED',
    rejectionReason: null,
    rejectionInfo: null,
    pauseReason: null,
    pausedUntil: null,
    previousCategory: null,
    origin: null,
    submittedByUserId: null,
    createdByUserId: null,
    ...over,
  } as unknown as WhatsAppMessageTemplate;
}

afterEach(() => jest.restoreAllMocks());

describe('TemplateNotifyService.notify', () => {
  it('goes to the submitter, else the creator, else the workspace owner: one notification', async () => {
    const submitter = build({
      [INVITES]: [[{ userId: 'sub' }, { userId: 'cre' }]],
    });
    await submitter.service.notify(
      row({ submittedByUserId: 'sub', createdByUserId: 'cre' }),
      'DISABLED',
    );
    expect(submitter.emitter.whatsappTemplateUpdate).toHaveBeenCalledTimes(1);
    expect(submitter.sent()[0]).toBe('sub');
    expect(submitter.asked).toEqual([WORKSPACE, INVITES]);

    const creator = build({ [INVITES]: [[{ userId: 'cre' }]] });
    await creator.service.notify(row({ createdByUserId: 'cre' }), 'DISABLED');
    expect(creator.emitter.whatsappTemplateUpdate).toHaveBeenCalledTimes(1);
    expect(creator.sent()[0]).toBe('cre');

    const owner = build();
    await owner.service.notify(row(), 'DISABLED');
    expect(owner.emitter.whatsappTemplateUpdate).toHaveBeenCalledTimes(1);
    expect(owner.sent()[0]).toBe('own');
    expect(owner.asked).toEqual([WORKSPACE]);
  });

  it('a submitter who left the workspace is skipped for the creator', async () => {
    // Only 'cre' still holds an ACCEPTED invitation.
    const t = build({ [INVITES]: [[{ userId: 'cre' }]] });
    await t.service.notify(
      row({ submittedByUserId: 'gone', createdByUserId: 'cre' }),
      'DISABLED',
    );
    expect(t.emitter.whatsappTemplateUpdate).toHaveBeenCalledTimes(1);
    expect(t.sent()[0]).toBe('cre');
  });

  it('when neither the submitter nor the creator is still a member, the owner is told', async () => {
    const t = build({ [INVITES]: [[]] });
    await t.service.notify(
      row({ submittedByUserId: 'gone', createdByUserId: 'left' }),
      'DISABLED',
    );
    expect(t.emitter.whatsappTemplateUpdate).toHaveBeenCalledTimes(1);
    expect(t.sent()[0]).toBe('own');
  });

  it('the owner as submitter needs no invitation (owner is always a member)', async () => {
    const t = build();
    await t.service.notify(
      row({ submittedByUserId: 'own', createdByUserId: 'own' }),
      'DISABLED',
    );
    expect(t.sent()[0]).toBe('own');
    expect(t.asked).toEqual([WORKSPACE]);
  });

  it('sends nothing, and does not throw, when there is nobody to tell', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const t = build({ [WORKSPACE]: [[]] });
    await expect(t.service.notify(row(), 'DISABLED')).resolves.toBeUndefined();
    expect(t.emitter.whatsappTemplateUpdate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('links to the library row', async () => {
    const t = build();
    await t.service.notify(row({ createdByUserId: 'u' }), 'REJECTED');
    expect(t.sent()[3].actionUrl).toBe('/w/ws/library?tab=whatsapp&item=row1');
  });

  it('origin APPROVED links back to the chat with waSend', async () => {
    const t = build({ [TEMPLATES]: [[]] });
    await t.service.notify(
      row({
        createdByUserId: 'u',
        origin: {
          kind: 'inbox_reply',
          threadKey: '41:abc',
          inboxItemId: 'item-1',
          contactName: 'Amy Flores',
        },
      }),
      'APPROVED',
    );
    expect(t.sent()[3].actionUrl).toBe(
      '/w/ws/inbox?thread=41%3Aabc&waSend=row1',
    );
    expect(t.sent()[2]).toBe('Made in Amy Flores’s chat');
  });

  it('an origin only changes the link for APPROVED', async () => {
    const t = build();
    await t.service.notify(
      row({
        createdByUserId: 'u',
        origin: {
          kind: 'inbox_reply',
          threadKey: '41:abc',
          inboxItemId: null,
          contactName: 'Amy Flores',
        },
      }),
      'REJECTED',
    );
    expect(t.sent()[3].actionUrl).toBe('/w/ws/library?tab=whatsapp&item=row1');
  });

  it('looks up the other active language only for APPROVED', async () => {
    const approved = build({ [TEMPLATES]: [[{ language: 'en_US' }]] });
    await approved.service.notify(
      row({ createdByUserId: 'u', language: 'ar' }),
      'APPROVED',
    );
    expect(approved.asked).toEqual([WORKSPACE, INVITES, TEMPLATES]);
    expect(approved.sent()[1]).toBe('weekend_box · ar is approved');
    expect(approved.sent()[2]).toBe('en_US was already active');
    expect(approved.sent()[3].metadata.otherActiveLanguage).toBe('en_US');

    const paused = build();
    await paused.service.notify(
      row({ createdByUserId: 'u', pauseReason: 'FIRST_PAUSE' }),
      'PAUSED',
    );
    expect(paused.asked).not.toContain(TEMPLATES);
    expect(paused.sent()[3].metadata.otherActiveLanguage).toBeNull();
  });

  it('metadata matches 5.15 (approved with an origin)', async () => {
    const t = build({ [TEMPLATES]: [[]] });
    await t.service.notify(
      row({
        createdByUserId: 'u',
        origin: {
          kind: 'inbox_reply',
          threadKey: '41:abc',
          inboxItemId: 'item-1',
          contactName: 'Amy Flores',
        },
      }),
      'APPROVED',
    );
    expect(t.sent()[3]).toEqual({
      priority: 'medium',
      actionUrl: '/w/ws/inbox?thread=41%3Aabc&waSend=row1',
      metadata: {
        workspaceId: 'ws',
        templateId: 'row1',
        groupKey: 'waba1:weekend_box',
        name: 'weekend_box',
        language: 'en_US',
        languageLabel: null,
        event: 'APPROVED',
        reason: null,
        pausedUntil: null,
        newCategory: null,
        previousCategory: null,
        // The inbox item id stays on the server.
        origin: { threadKey: '41:abc', contactName: 'Amy Flores' },
        otherActiveLanguage: null,
      },
    });
  });

  it('metadata carries the pause and the rejection reason codes', async () => {
    const until = new Date('2099-01-02T03:04:05.000Z');
    const paused = build();
    await paused.service.notify(
      row({
        createdByUserId: 'u',
        pauseReason: 'SECOND_PAUSE',
        pausedUntil: until,
      }),
      'PAUSED',
    );
    expect(paused.sent()[3].metadata).toMatchObject({
      event: 'PAUSED',
      reason: 'SECOND_PAUSE',
      pausedUntil: '2099-01-02T03:04:05.000Z',
    });
    expect(paused.sent()[3].priority).toBe('high');

    const rejected = build();
    await rejected.service.notify(
      row({
        createdByUserId: 'u',
        rejectionReason: 'INVALID_FORMAT',
        rejectionInfo: {
          reason: 'A variable is at the end of the body',
          recommendation: null,
        },
      }),
      'REJECTED',
    );
    expect(rejected.sent()[2]).toBe('A variable is at the end of the body');
    expect(rejected.sent()[3].metadata).toMatchObject({
      event: 'REJECTED',
      reason: 'INVALID_FORMAT',
      pausedUntil: null,
    });
  });

  it('recategorised takes the categories from `extra`, else from the row', async () => {
    const withExtra = build();
    await withExtra.service.notify(
      row({ createdByUserId: 'u', category: 'UTILITY' }),
      'RECATEGORISED',
      { previousCategory: 'UTILITY', newCategory: 'MARKETING' },
    );
    expect(withExtra.sent()[1]).toBe('Meta moved weekend_box to Marketing');
    expect(withExtra.sent()[3].metadata).toMatchObject({
      event: 'RECATEGORISED',
      newCategory: 'MARKETING',
      previousCategory: 'UTILITY',
    });

    const fromRow = build();
    await fromRow.service.notify(
      row({
        createdByUserId: 'u',
        category: 'MARKETING',
        previousCategory: 'UTILITY',
      }),
      'RECATEGORISED',
    );
    expect(fromRow.sent()[3].metadata).toMatchObject({
      newCategory: 'MARKETING',
      previousCategory: 'UTILITY',
    });
  });

  it('an emitter failure is logged, not thrown, and the log holds ids only', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const t = build();
    t.emitter.whatsappTemplateUpdate.mockRejectedValue(
      new Error('socket down'),
    );
    await expect(
      t.service.notify(row({ createdByUserId: 'u' }), 'DISABLED'),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('row1');
    expect(line).toContain('ws');
    expect(line).toContain('Error');
    expect(line).not.toContain('socket down');
    expect(line).not.toContain('weekend_box');
  });

  it('a query failure logs the error class and code, never its message', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const t = build();
    // A Drizzle failure embeds the query and its parameters in the message.
    const pg = Object.assign(new Error('duplicate key'), { code: '23505' });
    const drizzleErr = Object.assign(
      new Error('Failed query: select ... params: ws,waba1,weekend_box,en_US'),
      { name: 'DrizzleQueryError', cause: pg },
    );
    t.emitter.whatsappTemplateUpdate.mockRejectedValue(drizzleErr);
    await t.service.notify(row({ createdByUserId: 'u' }), 'DISABLED');
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('DrizzleQueryError');
    expect(line).toContain('23505');
    expect(line).not.toContain('weekend_box');
    expect(line).not.toContain('Failed query');
  });

  it('a database failure is logged, not thrown', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    // An empty queue makes the workspace query reject.
    const t = build({ [WORKSPACE]: [] });
    await expect(t.service.notify(row(), 'DISABLED')).resolves.toBeUndefined();
    expect(t.emitter.whatsappTemplateUpdate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('never reaches the network', async () => {
    const t = build();
    await t.service.notify(row({ createdByUserId: 'u' }), 'DISABLED');
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockUndiciCalls.n).toBe(0);
  });
});
