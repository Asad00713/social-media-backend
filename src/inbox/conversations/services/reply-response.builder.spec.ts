import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { InboxItem } from '../../../drizzle/schema/inbox.schema';
import { ReplyResponseBuilder } from './reply-response.builder';

const WS = 'ws-1';
const USER = 'u1';
const AT = new Date('2026-10-26T10:00:00.000Z');

function item(over: Partial<InboxItem> = {}): InboxItem {
  return {
    id: 'item-1',
    workspaceId: WS,
    channelId: 7,
    platform: 'facebook',
    type: 'comment',
    platformItemId: 'c-new',
    platformParentId: 'c-parent',
    platformPostId: 'p1',
    conversationId: null,
    threadKey: '7:p1',
    fromMe: true,
    status: 'replied',
    isHidden: false,
    authorHandle: 'brand',
    authorDisplayName: 'Brand',
    authorAvatarUrl: null,
    text: 'thanks!',
    platformCreatedAt: AT,
    repliedAt: null,
    metadata: {},
    ...over,
  } as unknown as InboxItem;
}

function build(opts: { row?: unknown; canDeleteDm?: boolean } = {}) {
  const found = {
    users: { id: USER, name: 'Sam', avatarUrl: null },
    channel: { username: '@brand', accountName: 'Brand' },
    parent: { id: 'parent-node' },
  };
  const db = {
    query: {
      users: { findFirst: jest.fn(() => Promise.resolve(found.users)) },
      socialMediaChannels: {
        findFirst: jest.fn(() => Promise.resolve(found.channel)),
      },
      inboxItems: { findFirst: jest.fn(() => Promise.resolve(found.parent)) },
    },
  };
  const inbox = {
    loadItemForResponse: jest.fn(),
    userRefOf: jest.fn(() =>
      Promise.resolve({ id: USER, name: 'Sam', avatarUrl: null }),
    ),
  };
  const presenter = {
    loadRowByThreadKey: jest.fn(() =>
      Promise.resolve('row' in opts ? opts.row : { id: 'conv-1' }),
    ),
  };
  const dm = opts.canDeleteDm ? { deleteDm: jest.fn() } : {};
  const dispatcher = {
    supportsDm: jest.fn(() => true),
    getDm: jest.fn(() => dm),
  };
  const builder = new ReplyResponseBuilder(
    db as never,
    inbox as never,
    presenter as never,
    dispatcher as never,
  );
  return { builder, inbox, presenter, db };
}

describe('ReplyResponseBuilder', () => {
  it('forComment builds the node for the sender and loads the row by the item thread key', async () => {
    const c = build();
    c.inbox.loadItemForResponse.mockResolvedValue(item());
    const out = await c.builder.forComment(WS, USER, { id: 'item-1' });
    expect(c.inbox.loadItemForResponse).toHaveBeenCalledWith(WS, 'item-1');
    expect(out.node.id).toBe('item-1');
    expect(out.node.parentId).toBe('parent-node');
    expect(out.node.fromMe).toBe(true);
    expect(out.node.sentBy).toEqual({ id: USER, name: 'Sam', avatarUrl: null });
    expect(out.node.actions.reply.allowed).toBe(true);
    // our own comment: no hide, no private reply
    expect(out.node.actions.hide.allowed).toBe(false);
    expect(out.node.actions.privateReply.allowed).toBe(false);
    expect(c.presenter.loadRowByThreadKey).toHaveBeenCalledWith(WS, '7:p1');
    expect(out.row).toEqual({ id: 'conv-1' });
  });

  it('forComment on a top-level comment has no parent node', async () => {
    const c = build();
    c.inbox.loadItemForResponse.mockResolvedValue(
      item({ platformParentId: null }),
    );
    const out = await c.builder.forComment(WS, USER, { id: 'item-1' });
    expect(out.node.parentId).toBeNull();
    expect(c.db.query.inboxItems.findFirst).not.toHaveBeenCalled();
  });

  it('an item with no thread key returns row null instead of failing the send', async () => {
    const c = build();
    c.inbox.loadItemForResponse.mockResolvedValue(item({ threadKey: null }));
    const out = await c.builder.forComment(WS, USER, { id: 'item-1' });
    expect(out.row).toBeNull();
    expect(c.presenter.loadRowByThreadKey).not.toHaveBeenCalled();
  });

  it('forDm builds a message entry from me, with the sender, and the row', async () => {
    const c = build({ canDeleteDm: true });
    c.inbox.loadItemForResponse.mockResolvedValue(
      item({
        type: 'dm',
        platformPostId: null,
        platformParentId: null,
        conversationId: 'conv',
        threadKey: '7:conv',
      }),
    );
    const out = await c.builder.forDm(WS, USER, { id: 'item-1' });
    expect(out.entry).toMatchObject({
      kind: 'message',
      id: 'item-1',
      from: 'me',
      text: 'thanks!',
      sentBy: { id: USER, name: 'Sam' },
      canDelete: true,
    });
    expect(c.presenter.loadRowByThreadKey).toHaveBeenCalledWith(WS, '7:conv');
  });

  it('forDm: canDelete is false when the platform cannot delete a DM', async () => {
    const c = build({ canDeleteDm: false });
    c.inbox.loadItemForResponse.mockResolvedValue(
      item({ type: 'dm', conversationId: 'conv', threadKey: '7:conv' }),
    );
    const out = await c.builder.forDm(WS, USER, { id: 'item-1' });
    expect(out.entry.canDelete).toBe(false);
  });

  describe('forDm quotes the message the send answered', () => {
    const SENT = {
      type: 'dm',
      platform: 'whatsapp',
      platformPostId: null,
      platformItemId: 'wamid.MINE',
      platformParentId: 'wamid.Q',
      conversationId: 'conv',
      threadKey: '7:conv',
    } as const;
    const PARENT = item({
      id: 'parent-1',
      type: 'dm',
      fromMe: false,
      platform: 'whatsapp',
      platformItemId: 'wamid.Q',
      platformParentId: null,
      conversationId: 'conv',
      authorDisplayName: 'Maya',
      text: 'Is it open Sunday?',
      metadata: { attachments: [{ kind: 'image', url: 'https://r2/q.jpg' }] },
    });

    it('carries the quote of the loaded parent', async () => {
      const c = build();
      c.inbox.loadItemForResponse.mockResolvedValue(item(SENT));
      c.db.query.inboxItems.findFirst.mockResolvedValue(PARENT as never);
      const out = await c.builder.forDm(WS, USER, { id: 'item-1' });
      expect(out.entry.replyTo).toEqual({
        authorName: 'Maya',
        text: 'Is it open Sunday?',
        attachment: 'image',
        thumbnailUrl: 'https://r2/q.jpg',
      });
    });

    it('looks the parent up only in the same workspace, channel and conversation, as a dm', async () => {
      const c = build();
      c.inbox.loadItemForResponse.mockResolvedValue(item(SENT));
      c.db.query.inboxItems.findFirst.mockResolvedValue(PARENT as never);
      await c.builder.forDm(WS, USER, { id: 'item-1' });
      const [arg] = c.db.query.inboxItems.findFirst.mock
        .calls[0] as unknown as [{ where: SQL }];
      const q = new PgDialect().sqlToQuery(arg.where);
      expect(q.sql).toContain('"inbox_items"."workspace_id" = $');
      expect(q.sql).toContain('"inbox_items"."channel_id" = $');
      expect(q.sql).toContain('"inbox_items"."conversation_id" = $');
      expect(q.sql).toContain('"inbox_items"."type" = $');
      expect(q.sql).toContain('"inbox_items"."platform_item_id" = $');
      expect(q.params).toEqual(
        expect.arrayContaining([WS, 7, 'conv', 'dm', 'wamid.Q']),
      );
    });

    it('a parent of another conversation is not used: the quote is null', async () => {
      const c = build();
      c.inbox.loadItemForResponse.mockResolvedValue(item(SENT));
      // Even if a lookup handed one back, a row of another thread never quotes.
      c.db.query.inboxItems.findFirst.mockResolvedValue(
        item({ ...PARENT, conversationId: 'other' }) as never,
      );
      const out = await c.builder.forDm(WS, USER, { id: 'item-1' });
      expect(out.entry.replyTo).toBeNull();
    });

    it('a parent that is not stored gives null', async () => {
      const c = build();
      c.inbox.loadItemForResponse.mockResolvedValue(item(SENT));
      c.db.query.inboxItems.findFirst.mockResolvedValue(undefined as never);
      const out = await c.builder.forDm(WS, USER, { id: 'item-1' });
      expect(out.entry.replyTo).toBeNull();
    });

    it('a send that answers nothing has no replyTo key and no lookup', async () => {
      const c = build();
      c.inbox.loadItemForResponse.mockResolvedValue(
        item({ ...SENT, platformParentId: null }),
      );
      const out = await c.builder.forDm(WS, USER, { id: 'item-1' });
      expect(out.entry).not.toHaveProperty('replyTo');
      expect(c.db.query.inboxItems.findFirst).not.toHaveBeenCalled();
    });

    it('Mastodon: our chosen reply is quoted, a chain parent is not', async () => {
      const masto = {
        ...SENT,
        platform: 'mastodon' as const,
        platformItemId: 's-MINE',
        platformParentId: 's-Q',
      };
      const parent = item({
        ...PARENT,
        platform: 'mastodon',
        platformItemId: 's-Q',
        metadata: {},
      });
      const chosen = build();
      chosen.inbox.loadItemForResponse.mockResolvedValue(
        item({ ...masto, metadata: { replyChosen: true } }),
      );
      chosen.db.query.inboxItems.findFirst.mockResolvedValue(parent as never);
      const a = await chosen.builder.forDm(WS, USER, { id: 'item-1' });
      expect(a.entry.replyTo).toMatchObject({ text: 'Is it open Sunday?' });

      const chain = build();
      chain.inbox.loadItemForResponse.mockResolvedValue(item(masto));
      chain.db.query.inboxItems.findFirst.mockResolvedValue(parent as never);
      const b = await chain.builder.forDm(WS, USER, { id: 'item-1' });
      expect(b.entry).not.toHaveProperty('replyTo');
    });
  });

  describe('an edited or reacted-to DM', () => {
    const DM = item({
      type: 'dm',
      platform: 'telegram',
      platformItemId: '42',
      platformPostId: null,
      platformParentId: null,
      conversationId: 'conv',
      threadKey: '7:conv',
      authoredByUserId: 'u-author',
      metadata: {
        editedAt: '2026-12-22T10:00:00.000Z',
        reactions: { me: '👍' },
      },
    } as Partial<InboxItem>);

    it('entryOfDm: its own author as sentBy, reactions, canEdit, and no row', async () => {
      const c = build({ canDeleteDm: true });
      c.inbox.userRefOf.mockResolvedValue({
        id: 'u-author',
        name: 'Ali',
        avatarUrl: null,
      });
      const entry = await c.builder.entryOfDm(WS, DM);
      expect(c.inbox.userRefOf).toHaveBeenCalledWith('u-author');
      expect(entry).toMatchObject({
        id: 'item-1',
        sentBy: { id: 'u-author', name: 'Ali' },
        canDelete: true,
        canEdit: true,
        editedAt: '2026-12-22T10:00:00.000Z',
        reactions: [{ emoji: '👍', count: 1, isMine: true }],
      });
      expect(c.presenter.loadRowByThreadKey).not.toHaveBeenCalled();
    });

    it('entryOfDm: an inbound message has no sentBy', async () => {
      const c = build();
      const entry = await c.builder.entryOfDm(
        WS,
        item({ ...DM, fromMe: false, authoredByUserId: null }),
      );
      expect(c.inbox.userRefOf).not.toHaveBeenCalled();
      expect(entry.sentBy).toBeNull();
      expect(entry).not.toHaveProperty('canEdit');
    });

    it('forUpdatedDm returns the entry and the row', async () => {
      const c = build();
      const out = await c.builder.forUpdatedDm(WS, DM);
      expect(out.entry).toMatchObject({ id: 'item-1', canEdit: true });
      expect(c.presenter.loadRowByThreadKey).toHaveBeenCalledWith(WS, '7:conv');
      expect(out.row).toEqual({ id: 'conv-1' });
    });
  });
});
