const rows: Array<Record<string, unknown>> = [];

jest.mock('../../../drizzle/db', () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => Promise.resolve(rows) }),
    }),
  },
}));

import { BridgeService } from './bridge.service';
import type { WhatsAppAgentState } from '../whatsapp-agent/whatsapp-agent.repository';

function link(over: Record<string, unknown>) {
  return {
    id: 'l',
    userId: 'user-1',
    channel: 'telegram',
    externalId: '42',
    displayName: 'Asad',
    defaultWorkspaceId: 'ws-1',
    status: 'active',
    metadata: { pending: { secret: 'x' } },
    ...over,
  };
}

describe('BridgeService.listLinks', () => {
  beforeEach(() => rows.splice(0));

  it('tells the two WhatsApp paths apart and adds the agent state, never key material', async () => {
    rows.push(
      link({ id: 'tg' }),
      link({ id: 'cloud', channel: 'whatsapp', externalId: '923001234567' }),
      link({ id: 'agent', channel: 'whatsapp', externalId: 'wa-agent:row-1' }),
    );
    const state: WhatsAppAgentState = {
      id: 'row-1',
      linkId: 'agent',
      status: 'broken',
      profileName: 'Asad',
      connectedAt: new Date('2026-12-13T10:00:00Z'),
      lastInboundAt: null,
      lastErrorCode: 100,
    };
    const agents = {
      statesForLinks: jest.fn().mockResolvedValue(new Map([['agent', state]])),
    };
    const svc = new BridgeService(
      {} as never,
      {} as never,
      {} as never,
      agents as never,
    );

    const out = await svc.listLinks('user-1');

    expect(agents.statesForLinks).toHaveBeenCalledWith(['agent']);
    expect(out).toEqual([
      {
        id: 'tg',
        channel: 'telegram',
        displayName: 'Asad',
        defaultWorkspaceId: 'ws-1',
        status: 'active',
      },
      {
        id: 'cloud',
        channel: 'whatsapp',
        displayName: 'Asad',
        defaultWorkspaceId: 'ws-1',
        status: 'active',
        transport: 'cloud_api',
      },
      {
        id: 'agent',
        channel: 'whatsapp',
        displayName: 'Asad',
        defaultWorkspaceId: 'ws-1',
        status: 'active',
        transport: 'agent',
        whatsappAgent: {
          status: 'broken',
          profileName: 'Asad',
          connectedAt: '2026-12-13T10:00:00.000Z',
          lastInboundAt: null,
          lastErrorCode: 100,
        },
      },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/secret|externalId|metadata/);
  });
});
