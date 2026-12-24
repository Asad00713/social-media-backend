import type { AgentToolDefinition } from '../maestro.types';
import { gateTools, policyOf, type GateDeps } from './capability-gate';
import { isConfirmCard, type ConfirmCard } from './confirm';
import { createContactsTools } from './contacts.tools';
import { createInboxManageTools } from './inbox-manage.tools';
import { policyFor } from './tool-policy';
import {
  CONV,
  USER_B,
  ctx,
  detail,
  fakes,
  row,
  type Fakes,
} from './testing/inbox-action-fakes';

function tools(f: Fakes, confirmBeforeSend = true) {
  const gate: GateDeps = {
    access: { assertCan: async () => 'MEMBER' as const } as GateDeps['access'],
    features: { check: async () => null },
    confirmBeforeSend,
  };
  const gated = gateTools(
    [...createInboxManageTools(f.deps), ...createContactsTools(f.deps)],
    gate,
  );
  return (name: string): AgentToolDefinition =>
    gated.find((t) => t.name === name)!;
}

const policy = (name: string, args: Record<string, unknown> = {}) => {
  const all = [
    ...createInboxManageTools(fakes().deps),
    ...createContactsTools(fakes().deps),
  ];
  return policyFor(policyOf(all.find((t) => t.name === name)!)!, args);
};

describe('inbox manage + contacts policies (mirror the REST routes)', () => {
  it.each([
    ['inbox_find', {}, 'inbox:view', 'R0'],
    ['inbox_contact_profile', {}, 'inbox:view', 'R0'],
    ['list_team_members', {}, 'team:view', 'R0'],
    ['inbox_triage', { action: 'assign' }, 'inbox:reply', 'R1'],
    ['inbox_note', { action: 'add' }, 'inbox:reply', 'R1'],
    ['inbox_scheduled', { action: 'list' }, 'inbox:view', 'R0'],
    ['inbox_scheduled', { action: 'schedule' }, 'inbox:reply', 'R2'],
    ['inbox_scheduled', { action: 'cancel' }, 'inbox:reply', 'R1'],
    ['saved_replies', { action: 'list' }, 'inbox:view', 'R0'],
    ['saved_replies', { action: 'delete' }, 'inbox:reply', 'R1'],
    ['inbox_settings', { action: 'get' }, 'inbox:view', 'R0'],
    ['inbox_settings', { action: 'update' }, 'inbox:view', 'R1'],
    ['contacts', { action: 'list' }, 'inbox:view', 'R0'],
    ['contacts', { action: 'create' }, 'inbox:reply', 'R1'],
    ['contacts', { action: 'tag' }, 'inbox:reply', 'R1'],
    ['contacts', { action: 'delete' }, 'contacts:manage', 'R2'],
  ])('%s %j → %s %s', (name, args, access, risk) => {
    expect(policy(name, args)).toMatchObject({ access, risk });
  });

  it('reads of outside content taint the turn', () => {
    expect(policy('inbox_find').taints).toBe(true);
    expect(policy('inbox_contact_profile').taints).toBe(true);
    expect(policy('contacts', { action: 'get' }).taints).toBe(true);
  });

  it('contact delete is always a web-only card; contacts sit behind the WhatsApp launch', () => {
    expect(policy('contacts', { action: 'delete' })).toMatchObject({
      alwaysConfirm: true,
      bridge: 'web-only',
      features: [{ plan: 'inbox:use' }, { launch: 'whatsapp' }],
    });
  });

  it('every inbox tool needs the inbox:use plan feature', () => {
    for (const name of [
      'inbox_find',
      'inbox_triage',
      'inbox_note',
      'saved_replies',
    ]) {
      expect(policy(name, { action: 'list' }).features).toContainEqual({
        plan: 'inbox:use',
      });
    }
  });
});

describe('inbox_find', () => {
  it("queries the caller's workspace with the filters given", async () => {
    const f = fakes();
    await tools(f)('inbox_find').handler(
      { assigned: 'me', unread: true, sort: 'window', channelIds: [3] },
      ctx(),
    );
    const [ws, user, q] = f.called('list')[0].args;
    expect([ws, user]).toEqual(['ws-1', 'u1']);
    expect(q).toMatchObject({
      assigned: 'me',
      unread: true,
      sort: 'window',
      channelIds: [3],
    });
  });

  it('withholds Threads rows: no name or text, and none at all on a text search', async () => {
    const f = fakes(
      detail({
        row: row({
          platform: 'threads',
          title: 'Secret Name',
          snippet: {
            authorLabel: 'Secret Name',
            text: 'secret words',
            fromMe: false,
            attachment: null,
          },
        }),
      }),
    );
    const listed = JSON.stringify(
      await tools(f)('inbox_find').handler({}, ctx()),
    );
    expect(listed).not.toContain('Secret Name');
    expect(listed).not.toContain('secret words');

    // The list rides in a reference payload: the counts are under `data`.
    const searched = (
      (await tools(f)('inbox_find').handler({ q: 'secret' }, ctx())) as {
        data: { showing: number; threadsLeftOut: number };
      }
    ).data;
    expect(searched.showing).toBe(0);
    expect(searched.threadsLeftOut).toBe(1);
  });

  it('marks the turn tainted', async () => {
    const f = fakes();
    const c = ctx();
    await tools(f)('inbox_find').handler({}, c);
    expect(c.turn?.tainted).toBe(true);
  });
});

describe('inbox_contact_profile', () => {
  it('withholds a Threads person entirely', async () => {
    const f = fakes(
      detail({ row: row({ platform: 'threads', title: 'Secret Name' }) }),
    );
    const out = JSON.stringify(
      await tools(f)('inbox_contact_profile').handler(
        { conversationId: CONV },
        ctx(),
      ),
    );
    expect(out).not.toContain('Secret Name');
    expect(f.called('getProfile')).toHaveLength(0);
  });
});

describe('list_team_members', () => {
  it('returns names, roles and ids — never emails', async () => {
    const f = fakes();
    const out = JSON.stringify(
      await tools(f)('list_team_members').handler({}, ctx()),
    );
    expect(out).toContain('Sara');
    expect(out).toContain(USER_B);
    expect(out).not.toContain('@example.com');
  });
});

describe('inbox_triage', () => {
  it('assign goes through bulk with the assignee', async () => {
    const f = fakes();
    await tools(f)('inbox_triage').handler(
      { action: 'assign', conversationIds: [CONV], assigneeUserId: USER_B },
      ctx(),
    );
    expect(f.called('bulk')[0].args).toEqual([
      'ws-1',
      'u1',
      { ids: [CONV], action: 'assign', assigneeUserId: USER_B },
    ]);
  });

  it('unassign sends a null assignee; later needs a time', async () => {
    const f = fakes();
    const t = tools(f)('inbox_triage');
    await t.handler({ action: 'unassign', conversationIds: [CONV] }, ctx());
    expect(
      (f.called('bulk')[0].args[2] as { assigneeUserId: unknown })
        .assigneeUserId,
    ).toBeNull();
    expect(
      await t.handler({ action: 'later', conversationIds: [CONV] }, ctx()),
    ).toEqual({
      error: expect.stringMatching(/laterPreset/),
    });
  });

  it('refuses ids that are not uuids', async () => {
    const f = fakes();
    await expect(
      tools(f)('inbox_triage').handler(
        { action: 'remove', conversationIds: ['x'] },
        ctx(),
      ),
    ).rejects.toThrow(/uuid/);
    expect(f.called('remove')).toHaveLength(0);
  });
});

describe('inbox_scheduled', () => {
  it('schedule is a card; refused past the window cap, before any card', async () => {
    const f = fakes(
      detail({
        latestSendLaterAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    );
    const t = tools(f)('inbox_scheduled');
    await expect(
      t.handler(
        {
          action: 'schedule',
          conversationId: CONV,
          text: 'Reminder',
          sendAt: new Date(Date.now() + 5 * 3600_000).toISOString(),
        },
        ctx(),
      ),
    ).rejects.toThrow(/latest time/);

    const card = (await t.handler(
      {
        action: 'schedule',
        conversationId: CONV,
        text: 'Reminder',
        sendAt: new Date(Date.now() + 1800_000).toISOString(),
      },
      ctx(),
    )) as ConfirmCard;
    expect(isConfirmCard(card)).toBe(true);
    expect(f.called('scheduledCreate')).toHaveLength(0);
  });
});

describe('contacts', () => {
  it('delete names the contact on a card and deletes only when approved', async () => {
    const f = fakes();
    const t = tools(f, false)('contacts');
    const id = '77777777-7777-4777-8777-777777777777';
    const card = (await t.handler(
      { action: 'delete', contactId: id },
      ctx(),
    )) as ConfirmCard;
    expect(card.questions[0].question).toContain('Ali Raza');
    expect(f.called('contactRemove')).toHaveLength(0);
    await t.handler(card.pendingAction!.args, { ...ctx(), approved: true });
    expect(f.called('contactRemove')[0].args).toEqual(['ws-1', id]);
  });
});
