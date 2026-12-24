import type { ToolContext } from '../maestro.types';
import {
  createReportsTools,
  reportsPolicy,
  type ReportsToolDeps,
} from './reports.tools';
import { policyFor } from './tool-policy';
import type { ConfirmText, ToolPolicy } from './tool-policy';

/** These tools build their card text synchronously; read it as such. */
function syncConfirm(p: ToolPolicy) {
  return (args: Record<string, unknown>, ctx: ToolContext): ConfirmText =>
    p.confirm!(args, ctx) as ConfirmText;
}

const CTX: ToolContext = { userId: 'u1', workspaceId: 'ws-1' };
const PLAN = [{ plan: 'insights:scheduled-reports' }];

const REPORT = {
  id: 'r-1',
  name: 'Client monthly',
  channelIds: [1],
  period: 'last_month',
  customFrom: null,
  customTo: null,
  compare: 'previous',
  chartMetric: 'reach',
  sections: ['brief'],
  note: null,
  logoMediaId: null,
  schedule: null,
  logoUrl: null,
  shareUrl: 'https://app.example/r/SECRET-SHARE-TOKEN',
  optedOut: [],
  teamSize: 3,
  nextRunAt: null,
  lastSentAt: null,
  lastError: null,
  createdBy: null,
  updatedBy: null,
  createdAt: 'x',
  updatedAt: 'x',
};

const SCHEDULE = {
  cadence: 'monthly',
  sendMinute: 540,
  sendToTeam: false,
  recipients: ['client@outside.com'],
  attachPdf: true,
};

function setup() {
  const calls: { method: string; args: unknown[] }[] = [];
  const rec =
    (method: string, value: unknown) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
      return Promise.resolve(value);
    };
  const deps = {
    reports: {
      list: rec('list', [REPORT]),
      get: rec('get', REPORT),
      create: rec('create', REPORT),
      update: rec('update', REPORT),
      remove: rec('remove', undefined),
      setShare: rec('setShare', { url: REPORT.shareUrl }),
      sendNow: rec('sendNow', { recipients: 2 }),
    },
  } as unknown as ReportsToolDeps;
  return { tool: createReportsTools(deps)[0], calls };
}

describe('reports policy', () => {
  it('reads are analytics:view R0 behind the reports plan', () => {
    for (const action of ['list', 'get']) {
      expect(reportsPolicy({ action })).toEqual({
        access: 'analytics:view',
        risk: 'R0',
        features: PLAN,
      });
    }
  });

  it('create/update without an email schedule are R1 reports:manage', () => {
    for (const action of ['create', 'update']) {
      const p = reportsPolicy({ action, name: 'x' });
      expect(p).toEqual({
        access: 'reports:manage',
        risk: 'R1',
        features: PLAN,
      });
    }
  });

  it('a schedule that emails people is R2, always confirmed, and names them', () => {
    const args = { action: 'create', name: 'Client', schedule: SCHEDULE };
    const p = reportsPolicy(args);
    expect(p.risk).toBe('R2');
    expect(p.alwaysConfirm).toBe(true);
    expect(p.access).toBe('reports:manage');
    expect(p.features).toEqual(PLAN);
    expect(syncConfirm(p)(args, CTX).summary).toContain('client@outside.com');
  });

  it.each(['send', 'delete'])('%s is R2 and always confirmed', (action) => {
    const p = reportsPolicy({ action, reportId: 'r-1' });
    expect(p).toMatchObject({
      access: 'reports:manage',
      risk: 'R2',
      alwaysConfirm: true,
      features: PLAN,
    });
    expect(syncConfirm(p)({ action, reportId: 'r-1' }, CTX).summary).toContain(
      'r-1',
    );
  });

  it('share on is R2 always confirmed; share off is R1', () => {
    expect(reportsPolicy({ action: 'share', enabled: true })).toMatchObject({
      risk: 'R2',
      alwaysConfirm: true,
    });
    expect(reportsPolicy({ action: 'share', enabled: false })).toEqual({
      access: 'reports:manage',
      risk: 'R1',
      features: PLAN,
    });
  });

  it('the tool uses this policy', () => {
    const { tool } = setup();
    expect(policyFor(tool.policy!, { action: 'send' }).alwaysConfirm).toBe(
      true,
    );
  });
});

describe('reports handler', () => {
  it('list reads ctx.workspaceId and never returns the share link', async () => {
    const { tool, calls } = setup();
    const out = (await tool.handler(
      { action: 'list', workspaceId: 'ws-evil' },
      CTX,
    )) as { reports: Record<string, unknown>[] };
    expect(calls[0]).toEqual({ method: 'list', args: ['ws-1'] });
    expect(out.reports[0].isShared).toBe(true);
    expect(JSON.stringify(out)).not.toContain('SECRET-SHARE-TOKEN');
  });

  it('create passes the settings and the caller', async () => {
    const { tool, calls } = setup();
    await tool.handler(
      {
        action: 'create',
        name: ' Client ',
        channelIds: [1],
        schedule: SCHEDULE,
      },
      CTX,
    );
    expect(calls[0].method).toBe('create');
    expect(calls[0].args[0]).toBe('ws-1');
    expect(calls[0].args[1]).toBe('u1');
    expect(calls[0].args[2]).toMatchObject({
      name: 'Client',
      channelIds: [1],
      schedule: { recipients: ['client@outside.com'], weekday: null },
    });
  });

  it('update sends only the fields given', async () => {
    const { tool, calls } = setup();
    await tool.handler({ action: 'update', reportId: 'r-1', note: 'hi' }, CTX);
    expect(calls[0].args).toEqual(['ws-1', 'u1', 'r-1', { note: 'hi' }]);
  });

  it('send, share, delete act on ctx.workspaceId', async () => {
    const { tool, calls } = setup();
    expect(
      await tool.handler({ action: 'send', reportId: 'r-1' }, CTX),
    ).toEqual({ queued: true, recipients: 2 });
    await tool.handler(
      { action: 'share', reportId: 'r-1', enabled: false },
      CTX,
    );
    await tool.handler({ action: 'delete', reportId: 'r-1' }, CTX);
    expect(calls.map((c) => [c.method, c.args[0]])).toEqual([
      ['sendNow', 'ws-1'],
      ['setShare', 'ws-1'],
      ['remove', 'ws-1'],
    ]);
    expect(calls[1].args[3]).toBe(false);
  });

  it('an id-less action calls nothing', async () => {
    const { tool, calls } = setup();
    await tool.handler({ action: 'delete' }, CTX);
    expect(calls).toHaveLength(0);
  });
});
