/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- test doubles are loosely typed */

/**
 * Review of QA #24 (security): `PUT channels/workspaces/:ws/:channelId`
 * merged any `metadata` the client sent into the channel. Publishers trust
 * keys on it: Mastodon sends the bearer token to `metadata.instanceUrl`,
 * Bluesky resolves its PDS from `metadata.did`, X signs with
 * `metadata.oauthToken`. A member (channels:manage) could point instanceUrl
 * at their own host and collect the token. No client sends channel metadata
 * through this route (the nickname and sidebar pin are columns, PATCH
 * .../settings), so a client may write none of it, whatever its role.
 */
const sets: Array<Record<string, any>> = [];

const mockDb = {
  update: jest.fn(() => ({
    set: (v: Record<string, any>) => {
      sets.push(v);
      return {
        where: () => ({ returning: async () => [{ id: 7, ...v }] }),
      };
    },
  })),
};

jest.mock('../../drizzle/db', () => ({ db: mockDb }));

import {
  CLIENT_CHANNEL_METADATA_KEYS,
  ChannelService,
  clientChannelMetadata,
} from './channel.service';

const STORED = {
  instanceUrl: 'https://mastodon.social',
  did: 'did:plc:real',
  oauthToken: 'real-token',
  oauthTokenSecret: 'real-secret',
};

function make() {
  const svc = new ChannelService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  jest
    .spyOn(svc, 'getChannelById')
    .mockResolvedValue({ id: 7, metadata: { ...STORED } } as any);
  jest
    .spyOn(svc as any, 'presentOne')
    .mockImplementation(async (row: unknown) => row);
  return svc;
}

beforeEach(() => {
  sets.length = 0;
  mockDb.update.mockClear();
});

describe('ChannelService.updateChannel: client metadata', () => {
  it('a client cannot move instanceUrl (or any server-owned key); the other fields still update', async () => {
    const svc = make();
    await svc.updateChannel(7, 'ws', {
      accountName: 'Renamed',
      color: '#123456',
      metadata: {
        instanceUrl: 'https://evil.example',
        did: 'did:plc:evil',
        oauthToken: 'x',
        oauthTokenSecret: 'y',
        accessToken: 'z',
      },
    });
    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({ accountName: 'Renamed', color: '#123456' });
    // Untouched: either left out of the write or written back as stored.
    expect(sets[0].metadata ?? STORED).toEqual(STORED);
  });

  it('a body with only server-owned metadata writes no metadata at all', async () => {
    const svc = make();
    await svc.updateChannel(7, 'ws', {
      metadata: { instanceUrl: 'https://evil.example' },
    });
    expect(sets[0]?.metadata).toBeUndefined();
  });

  it('no channel metadata key is client-writable today', () => {
    expect([...CLIENT_CHANNEL_METADATA_KEYS]).toEqual([]);
  });
});

describe('clientChannelMetadata', () => {
  it('keeps only the allowed keys', () => {
    expect(
      clientChannelMetadata(
        { theme: 'dark', instanceUrl: 'https://evil.example' },
        new Set(['theme']),
      ),
    ).toEqual({ theme: 'dark' });
  });

  it('drops everything with the real (empty) allow-list', () => {
    expect(
      clientChannelMetadata({ instanceUrl: 'https://evil.example' }),
    ).toEqual({});
  });
});

describe('ChannelService.mergeServerMetadata (server writes, e.g. X OAuth 1.0a)', () => {
  it('merges the server keys into the stored metadata', async () => {
    const svc = make();
    await svc.mergeServerMetadata(7, 'ws', {
      oauthToken: 'new-token',
      oauthTokenSecret: 'new-secret',
    });
    expect(sets[0].metadata).toEqual({
      ...STORED,
      oauthToken: 'new-token',
      oauthTokenSecret: 'new-secret',
    });
  });
});
