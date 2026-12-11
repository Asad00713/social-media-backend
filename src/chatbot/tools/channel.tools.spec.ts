/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- test doubles are loosely typed */
import { createChannelTools } from './channel.tools';

/**
 * The chatbot's channel tools hand channels to the model (a third party),
 * which may repeat them in the chat. They go through the same public
 * serializer as the channel routes: no token or secret from `metadata`.
 */
const secretChannel = () => ({
  id: 7,
  workspaceId: 'ws',
  platform: 'twitter',
  platformAccountId: '12345',
  accountName: 'Acme',
  accessToken: 'enc',
  refreshToken: 'enc',
  metadata: {
    oauthToken: 'tok',
    oauthTokenSecret: 'sec',
    fbUserAccessToken: 'fb',
    instanceUrl: 'https://mastodon.social',
    pageId: 'p1',
  },
});

const SAFE_METADATA = { instanceUrl: 'https://mastodon.social', pageId: 'p1' };

function tools() {
  const channelService = {
    getWorkspaceChannels: jest.fn(() => Promise.resolve([secretChannel()])),
    getChannelById: jest.fn(() => Promise.resolve(secretChannel())),
  };
  const list = createChannelTools(channelService as any);
  const tool = (name: string) => list.find((t) => t.name === name)!;
  return { tool };
}

const CTX = { userId: 'u1', workspaceId: 'ws' } as any;

describe('chatbot channel tools', () => {
  it('list_channels returns no secrets', async () => {
    const res: any = await tools().tool('list_channels').execute({}, CTX);
    expect(res.success).toBe(true);
    expect(res.data.channels[0].metadata).toEqual(SAFE_METADATA);
    expect(res.data.channels[0]).not.toHaveProperty('accessToken');
    expect(JSON.stringify(res)).not.toMatch(/tok|sec|"fb"/);
  });

  it('get_channel_details returns no secrets', async () => {
    const res: any = await tools()
      .tool('get_channel_details')
      .execute({ channelId: 7 }, CTX);
    expect(res.success).toBe(true);
    expect(res.data.metadata).toEqual(SAFE_METADATA);
    expect(res.data).not.toHaveProperty('refreshToken');
  });
});
