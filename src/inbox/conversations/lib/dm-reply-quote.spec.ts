import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { DbOrTx } from '../../../drizzle/db';
import type { InboxItem } from '../../../drizzle/schema/inbox.schema';
import { loadDmReplyTo } from './dm-reply-quote';

const WS = 'ws-1';
const AT = new Date('2026-12-21T10:00:00.000Z');

function item(over: Partial<InboxItem> = {}): InboxItem {
  return {
    id: 'sent-1',
    workspaceId: WS,
    channelId: 7,
    platform: 'whatsapp',
    type: 'dm',
    platformItemId: 'wamid.MINE',
    platformParentId: 'wamid.Q',
    platformPostId: null,
    conversationId: 'conv',
    threadKey: '7:conv',
    fromMe: true,
    authorHandle: 'brand',
    authorDisplayName: 'Brand',
    authorAvatarUrl: null,
    text: 'on it',
    platformCreatedAt: AT,
    metadata: {},
    ...over,
  } as unknown as InboxItem;
}

const PARENT = item({
  id: 'parent-1',
  fromMe: false,
  platformItemId: 'wamid.Q',
  platformParentId: null,
  authorDisplayName: 'Maya',
  text: 'Is it open Sunday?',
});

function fakeDb(found: InboxItem | undefined) {
  const findFirst = jest.fn((...args: unknown[]) => {
    void args;
    return Promise.resolve(found);
  });
  return {
    db: { query: { inboxItems: { findFirst } } } as unknown as DbOrTx,
    findFirst,
  };
}

const sqlOf = (s: SQL) => new PgDialect().sqlToQuery(s);

describe('loadDmReplyTo', () => {
  it('quotes the loaded parent', async () => {
    const { db } = fakeDb(PARENT);
    await expect(loadDmReplyTo(db, WS, item())).resolves.toEqual({
      authorName: 'Maya',
      text: 'Is it open Sunday?',
      attachment: null,
      thumbnailUrl: null,
    });
  });

  it('a parent that is not stored gives null', async () => {
    const { db } = fakeDb(undefined);
    await expect(loadDmReplyTo(db, WS, item())).resolves.toBeNull();
  });

  it('no lookup, and no quote, where the entry cannot carry one', async () => {
    const slack = fakeDb(PARENT);
    await expect(
      loadDmReplyTo(slack.db, WS, item({ platform: 'slack' })),
    ).resolves.toBeUndefined();
    const bare = fakeDb(PARENT);
    await expect(
      loadDmReplyTo(bare.db, WS, item({ platformParentId: null })),
    ).resolves.toBeUndefined();
    expect(slack.findFirst).not.toHaveBeenCalled();
    expect(bare.findFirst).not.toHaveBeenCalled();
  });

  it('a parent of another conversation never quotes', async () => {
    const { db } = fakeDb(item({ ...PARENT, conversationId: 'other' }));
    await expect(loadDmReplyTo(db, WS, item())).resolves.toBeNull();
  });

  it('resolves a parent named by an alias of its send', async () => {
    // The customer answered photo 1; the row is stored under photo 3's id.
    const sent = item({
      ...PARENT,
      fromMe: true,
      platformItemId: 'wamid.P3',
      text: 'the photos',
      metadata: { platformAliases: ['wamid.P1', 'wamid.P2'] },
    });
    const { db } = fakeDb(sent);
    const reply = item({ fromMe: false, platformParentId: 'wamid.P1' });
    await expect(loadDmReplyTo(db, WS, reply)).resolves.toMatchObject({
      authorName: 'You',
      text: 'the photos',
    });
  });

  it('a row whose aliases do not name the parent is not used', async () => {
    const stray = item({ ...PARENT, platformItemId: 'wamid.OTHER' });
    const { db } = fakeDb(stray);
    await expect(loadDmReplyTo(db, WS, item())).resolves.toBeNull();
  });

  it('looks up by id or alias, scoped to workspace, channel, conversation and dm, the id itself first', async () => {
    const { db, findFirst } = fakeDb(PARENT);
    await loadDmReplyTo(db, WS, item());
    const [arg] = findFirst.mock.calls[0] as unknown as [
      { where: SQL; orderBy: SQL[] },
    ];
    const where = sqlOf(arg.where);
    expect(where.sql).toContain('"inbox_items"."workspace_id" = $');
    expect(where.sql).toContain('"inbox_items"."channel_id" = $');
    expect(where.sql).toContain('"inbox_items"."conversation_id" = $');
    expect(where.sql).toContain('"inbox_items"."type" = $');
    expect(where.sql).toContain('"inbox_items"."platform_item_id" = $');
    expect(where.sql).toContain(
      `"inbox_items"."metadata"->'platformAliases' @> jsonb_build_array(`,
    );
    expect(where.params).toEqual(
      expect.arrayContaining([WS, 7, 'conv', 'dm', 'wamid.Q']),
    );
    const order = sqlOf(arg.orderBy[0]);
    expect(order.sql).toBe('("inbox_items"."platform_item_id" = $1) desc');
    expect(order.params).toEqual(['wamid.Q']);
  });
});
