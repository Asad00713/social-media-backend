/* eslint-disable @typescript-eslint/no-unsafe-return -- test doubles are loosely typed */
// A re-ingested row takes a fresh avatar (an expired Meta URL, a changed
// Discord hash) and keeps the stored one when the new value is null. The
// conflict clause is read off the insert chain and rendered to SQL.
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

let conflictSet: Record<string, unknown> | null = null;

function chain(
  result: () => unknown,
  onCall?: (name: string, args: unknown[]) => void,
) {
  const c: any = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown) => res(result());
        }
        return (...args: unknown[]) => {
          onCall?.(prop, args);
          return c;
        };
      },
    },
  );
  return c;
}

jest.mock('../drizzle/db', () => ({
  db: {
    select: jest.fn(() => chain(() => [])),
    // No row back: the service stops right after the upsert.
    insert: jest.fn(() =>
      chain(
        () => [],
        (name, args) => {
          if (name === 'onConflictDoUpdate') {
            conflictSet = (args[0] as { set: Record<string, unknown> }).set;
          }
        },
      ),
    ),
  },
}));

import { InboxService } from './inbox.service';

const dialect = new PgDialect();
const sqlOf = (v: unknown) => dialect.sqlToQuery(v as SQL).sql;

function build() {
  return new InboxService(
    { emit: jest.fn() } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { get: jest.fn() } as never,
    {} as never,
    {} as never,
  );
}

const FRESH_FIRST =
  'COALESCE(EXCLUDED.author_avatar_url, "inbox_items"."author_avatar_url")';

describe('InboxService — a fresh avatar replaces the stored one', () => {
  beforeEach(() => {
    conflictSet = null;
  });

  it('upsertDm prefers the incoming avatar, and keeps the stored one for null', async () => {
    await build().upsertDm({
      workspaceId: 'ws-1',
      channelId: 7,
      platform: 'instagram',
      conversationId: 'acct:igsid',
      platformItemId: 'm1',
      authorAvatarUrl:
        'https://media.test/inbox/avatars/instagram/igsid.jpg?v=2',
      text: 'hi',
      platformCreatedAt: new Date(),
    });

    expect(sqlOf(conflictSet?.authorAvatarUrl)).toBe(FRESH_FIRST);
  });

  it('a comment upsert does the same', async () => {
    await build().upsertComment({
      workspaceId: 'ws-1',
      channelId: 7,
      platform: 'instagram',
      platformItemId: 'c1',
      platformPostId: 'p1',
      authorAvatarUrl: 'https://scontent.cdninstagram.com/new.jpg',
      text: 'nice',
      platformCreatedAt: new Date(),
    });

    expect(sqlOf(conflictSet?.authorAvatarUrl)).toBe(FRESH_FIRST);
  });

  it('the other author fields keep the first writer', async () => {
    await build().upsertDm({
      workspaceId: 'ws-1',
      channelId: 7,
      platform: 'instagram',
      conversationId: 'acct:igsid',
      platformItemId: 'm1',
      text: 'hi',
      platformCreatedAt: new Date(),
    });

    expect(sqlOf(conflictSet?.authorDisplayName)).toBe(
      'COALESCE("inbox_items"."author_display_name", EXCLUDED.author_display_name)',
    );
  });
});
