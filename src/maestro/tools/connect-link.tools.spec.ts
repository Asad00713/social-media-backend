import { NotFoundException } from '@nestjs/common';
import type { ToolContext } from '../maestro.types';
import { gateTools, policyOf } from './capability-gate';
import { isConfirmCard, type ConfirmCard } from './confirm';
import { policyFor } from './tool-policy';
import { createConnectLinkTools } from './connect-link.tools';

const WS = 'ws1';
const RAW_TOKEN = 'rawTokenThatMustNeverLeak123';
const URL = `https://app.example.com/c/${RAW_TOKEN}`;

function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    userId: 'u1',
    workspaceId: WS,
    role: 'ADMIN',
    turn: { tainted: false },
    ...over,
  };
}

function link(over: Record<string, unknown> = {}) {
  return {
    id: 'l1',
    email: 'client@example.com',
    networks: ['instagram', 'facebook'],
    status: 'open',
    expiresAt: '2026-12-31T10:00:00.000Z',
    createdAt: '2026-12-24T10:00:00.000Z',
    lastSentAt: '2026-12-24T10:00:00.000Z',
    createdBy: { id: 'u1', name: 'Asad', avatarUrl: null },
    connected: [],
    ...over,
  };
}

function makeDeps() {
  return {
    connectLinks: {
      // Open links of THIS workspace only, as the service lists them.
      list: jest.fn(async (ws: string) => (ws === WS ? [link()] : [])),
      create: jest.fn(async () => ({ link: link({ id: 'l2' }), url: URL })),
      resend: jest.fn(async (ws: string, id: string) => {
        if (ws !== WS || id !== 'l1') throw new NotFoundException('nope');
        return { link: link() };
      }),
      revoke: jest.fn(async () => ({ link: link({ status: 'revoked' }) })),
    },
  };
}
type Deps = ReturnType<typeof makeDeps>;

function gated(
  d: Deps,
  opts: { allowed?: string[]; confirmBeforeSend?: boolean } = {},
) {
  const allowed = opts.allowed ?? ['channels:connect'];
  const tools = gateTools(createConnectLinkTools(d as never), {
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

describe('connect_link policies', () => {
  const [tool] = createConnectLinkTools(makeDeps() as never);
  const p = (action: string) => policyFor(policyOf(tool)!, { action });

  it('list is R0 but needs channels:connect, as the REST controller does', () => {
    expect([p('list').access, p('list').risk]).toEqual([
      'channels:connect',
      'R0',
    ]);
  });

  it.each(['send', 'resend', 'revoke', 'unknown'])(
    '%s is R2 channels:connect, always confirmed, web only',
    (action) => {
      const policy = p(action);
      expect(policy).toMatchObject({
        access: 'channels:connect',
        risk: 'R2',
        alwaysConfirm: true,
        bridge: 'web-only',
      });
    },
  );
});

describe('connect_link', () => {
  it('send cards even with the confirm setting off, and sends nothing', async () => {
    const d = makeDeps();
    const run = gated(d, { confirmBeforeSend: false });
    const c = card(
      await run({
        action: 'send',
        email: 'client@example.com',
        networks: ['instagram'],
      }),
    );
    expect(d.connectLinks.create).not.toHaveBeenCalled();
    expect(c.alwaysConfirm).toBe(true);
    expect(c.questions[0].question).toContain('client@example.com');
    expect(c.questions[0].question).toContain('Instagram');
  });

  it('the released send emails the link and never returns its URL or token', async () => {
    const d = makeDeps();
    const run = gated(d);
    const result = await run(
      {
        action: 'send',
        email: 'client@example.com',
        networks: ['instagram'],
      },
      ctx({ approved: true }),
    );
    expect(d.connectLinks.create).toHaveBeenCalledWith(WS, 'u1', {
      email: 'client@example.com',
      networks: ['instagram'],
      send: true,
    });
    const json = JSON.stringify(result);
    expect(json).not.toContain(RAW_TOKEN);
    expect(json).not.toContain('/c/');
    expect(json).not.toMatch(/"url"/);
    expect(result).toMatchObject({ ok: true, emailed: true });
  });

  it('list never returns a URL or token either', async () => {
    const d = makeDeps();
    d.connectLinks.list.mockResolvedValue([
      // Even if a DTO ever grew one, the view only copies known fields.
      { ...link(), url: URL, tokenEncrypted: RAW_TOKEN } as never,
    ]);
    const run = gated(d);
    const json = JSON.stringify(await run({ action: 'list' }));
    expect(json).not.toContain(RAW_TOKEN);
    expect(json).toContain('client@example.com');
  });

  it('send without an email is refused before any card (no copy-link path)', async () => {
    const d = makeDeps();
    const run = gated(d);
    await expect(
      run({ action: 'send', networks: ['instagram'] }),
    ).rejects.toThrow(/email/);
    expect(d.connectLinks.create).not.toHaveBeenCalled();
  });

  it('send refuses a network a link cannot offer', async () => {
    const d = makeDeps();
    const run = gated(d);
    await expect(
      run({
        action: 'send',
        email: 'client@example.com',
        networks: ['discord'],
      }),
    ).rejects.toThrow(/cannot offer discord/);
  });

  it.each(['resend', 'revoke'])(
    '%s refuses a link id that is not an open link of this workspace',
    async (action) => {
      const d = makeDeps();
      const run = gated(d);
      await expect(
        run({ action, linkId: 'link-of-another-workspace' }),
      ).rejects.toThrow(/No open connect link/);
      await expect(
        run(
          { action, linkId: 'link-of-another-workspace' },
          ctx({ approved: true }),
        ),
      ).rejects.toThrow(/No open connect link/);
      expect(d.connectLinks.resend).not.toHaveBeenCalled();
      expect(d.connectLinks.revoke).not.toHaveBeenCalled();
    },
  );

  it('a role without channels:connect cannot even list', async () => {
    const d = makeDeps();
    const run = gated(d, { allowed: ['channels:manage'] });
    await expect(run({ action: 'list' })).rejects.toThrow(/role/);
    expect(d.connectLinks.list).not.toHaveBeenCalled();
  });
});
