/* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await -- the chainable db double is loosely typed */
// The realtime entry of a new dm row carries the same quote the timeline and
// the send response show. InboxService imports `db` as a module singleton, so
// the module is mocked: the upsert resolves the scripted row and the parent
// lookup resolves the scripted parent.
let upserted: Array<Record<string, unknown>> = [];
let parent: Record<string, unknown> | undefined;
const findParent = jest.fn(
  (): Promise<Record<string, unknown> | undefined> => Promise.resolve(parent),
);

function chain(result: () => unknown) {
  const c: any = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown) => res(result());
        }
        return () => c;
      },
    },
  );
  return c;
}

jest.mock('../drizzle/db', () => ({
  db: {
    select: jest.fn(() => chain(() => [])),
    insert: jest.fn(() => chain(() => upserted)),
    update: jest.fn(() => chain(() => undefined)),
    query: {
      users: {
        findFirst: jest.fn(async () => ({
          id: 'u1',
          name: 'Sam',
          avatarUrl: null,
        })),
      },
      inboxItems: { findFirst: () => findParent() },
    },
  },
}));

import { InboxService } from './inbox.service';

const WS = 'ws-1';
const CH = 7;
const NOW = new Date('2026-12-21T10:00:00.000Z');

function dmRow(over: Record<string, unknown> = {}) {
  return {
    id: 'row-1',
    workspaceId: WS,
    channelId: CH,
    platform: 'whatsapp',
    type: 'dm',
    platformItemId: 'wamid.R',
    platformParentId: 'wamid.Q',
    platformPostId: null,
    conversationId: 'conv',
    threadKey: `${CH}:conv`,
    fromMe: false,
    authoredByUserId: null,
    isHidden: false,
    authorPlatformId: null,
    ourPostId: null,
    status: 'unread',
    text: 'yes please',
    authorHandle: 'maya',
    authorDisplayName: 'Maya',
    authorAvatarUrl: null,
    metadata: {},
    platformCreatedAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    inserted: true,
    ...over,
  };
}

function build() {
  const realtime = { timelineAppended: jest.fn(), countsChanged: jest.fn() };
  const sync = {
    syncThread: jest.fn(async () => ({ conversationId: 'conv-1' })),
  };
  const service = new InboxService(
    { emit: jest.fn() } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    realtime as never,
    sync as never,
    { enqueue: jest.fn(), syncOrEnqueue: jest.fn() } as never,
    { get: jest.fn() } as never,
    { newInbound: jest.fn(async () => undefined) } as never,
    {} as never, // SendLockService: unused on this path
  );
  return { service, realtime };
}

const input = (over: Record<string, unknown> = {}) => ({
  workspaceId: WS,
  channelId: CH,
  platform: 'whatsapp' as const,
  conversationId: 'conv',
  platformItemId: 'wamid.R',
  platformParentId: 'wamid.Q',
  text: 'yes please',
  platformCreatedAt: NOW,
  ...over,
});

/** The entry of the one timelineAppended call. */
function entryOf(realtime: { timelineAppended: jest.Mock }) {
  expect(realtime.timelineAppended).toHaveBeenCalledTimes(1);
  return (realtime.timelineAppended.mock.calls[0] as unknown[])[2] as Record<
    string,
    unknown
  >;
}

beforeEach(() => {
  upserted = [];
  parent = undefined;
  findParent.mockClear();
});

describe('realtime timeline entry of a new dm carries its quote', () => {
  it('a reply whose parent is stored: replyTo with its author and text', async () => {
    const { service, realtime } = build();
    upserted = [dmRow()];
    parent = dmRow({
      id: 'parent-1',
      platformItemId: 'wamid.Q',
      platformParentId: null,
      fromMe: true,
      text: 'Shall I book you in?',
    });
    await service.upsertDm(input());
    expect(entryOf(realtime).replyTo).toEqual({
      authorName: 'You',
      text: 'Shall I book you in?',
      attachment: null,
      thumbnailUrl: null,
    });
  });

  it('a reply whose parent is not stored: replyTo null', async () => {
    const { service, realtime } = build();
    upserted = [dmRow()];
    await service.upsertDm(input());
    expect(entryOf(realtime)).toHaveProperty('replyTo', null);
  });

  it('a platform without quotes: no replyTo key and no lookup', async () => {
    const { service, realtime } = build();
    upserted = [dmRow({ platform: 'slack' })];
    await service.upsertDm(input({ platform: 'slack' }));
    expect(entryOf(realtime)).not.toHaveProperty('replyTo');
    expect(findParent).not.toHaveBeenCalled();
  });

  it('a failed parent lookup still sends the entry, without a quote', async () => {
    const { service, realtime } = build();
    upserted = [dmRow()];
    findParent.mockRejectedValueOnce(new Error('db down'));
    await service.upsertDm(input());
    expect(entryOf(realtime)).toMatchObject({ kind: 'message', id: 'row-1' });
    expect(entryOf(realtime)).not.toHaveProperty('replyTo');
  });
});
