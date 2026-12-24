import { NotFoundException } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../../drizzle/schema';
import type { DbType } from '../../drizzle/db';

const loadReplyContext = jest.fn();
jest.mock('../../inbox/conversations/lib/reply-context', () => ({
  loadReplyContext: (...args: unknown[]): unknown =>
    loadReplyContext(...args) as unknown,
}));

import {
  AutocompleteContextService,
  CAPTION_HISTORY_LIMIT,
  maestroHistoryQuery,
  ownCaptionsQuery,
  ownRepliesQuery,
  pickCaptions,
  preferencesQuery,
  savedReplyTitlesQuery,
} from './autocomplete-context.service';
import type { BrandVoiceService } from '../../brand-voice/brand-voice.service';

const mockDb = drizzle.mock({ schema }) as unknown as DbType;
const USER = '11111111-1111-4111-8111-111111111111';
const WS = '22222222-2222-4222-8222-222222222222';
const CONV = '33333333-3333-4333-8333-333333333333';

describe('context queries are scoped to the caller', () => {
  it("maestro: only this user's own messages, in this workspace", () => {
    const { sql, params } = maestroHistoryQuery(mockDb, USER, WS).toSQL();
    expect(sql).toContain('from "chat_messages"');
    expect(sql).toContain(
      'inner join "conversations" on "conversations"."id" = "chat_messages"."conversation_id"',
    );
    expect(sql).toContain('"conversations"."user_id" = $');
    expect(sql).toContain('"conversations"."workspace_id" = $');
    expect(sql).toContain('"chat_messages"."role" = $');
    expect(params).toEqual(expect.arrayContaining([USER, WS, 'user']));
    expect(sql).toMatch(
      /order by "chat_messages"."created_at" desc limit \$\d+$/,
    );
    expect(params[params.length - 1]).toBe(20);
  });

  it("composer: only this user's own LIVE posts in this workspace", () => {
    const { sql, params } = ownCaptionsQuery(mockDb, USER, WS).toSQL();
    expect(sql).toContain('from "posts"');
    expect(sql).toContain('"posts"."workspace_id" = $');
    expect(sql).toContain('"posts"."created_by_id" = $');
    expect(sql).toContain('"posts"."deleted_at" is null');
    expect(params).toEqual(expect.arrayContaining([USER, WS]));
  });

  it('inbox: only replies THIS user wrote, in this workspace, never on Threads', () => {
    const { sql, params } = ownRepliesQuery(mockDb, USER, WS).toSQL();
    expect(sql).toContain('from "inbox_items"');
    expect(sql).toContain('"inbox_items"."workspace_id" = $');
    expect(sql).toContain('"inbox_items"."authored_by_user_id" = $');
    expect(sql).toContain('"inbox_items"."from_me" = $');
    expect(sql).toContain('"inbox_items"."platform" in (');
    expect(params).toEqual(expect.arrayContaining([USER, WS, true]));
    expect(params).toContain('instagram');
    expect(params).not.toContain('threads');
  });

  it('inbox: saved reply names of this workspace, not deleted ones', () => {
    const { sql, params } = savedReplyTitlesQuery(mockDb, WS).toSQL();
    expect(sql).toContain('select "name" from "inbox_saved_replies"');
    expect(sql).toContain('"inbox_saved_replies"."workspace_id" = $');
    expect(sql).toContain('"inbox_saved_replies"."deleted_at" is null');
    expect(params).toContain(WS);
  });

  it("preferences: this user's row", () => {
    const { sql, params } = preferencesQuery(mockDb, USER).toSQL();
    expect(sql).toContain('select "preferences" from "users"');
    expect(sql).toContain('"users"."id" = $');
    expect(params).toContain(USER);
  });
});

describe('pickCaptions', () => {
  const row = (
    content: string | null,
    platforms: string[] = [],
    platformContent: Record<string, { text?: string }> = {},
  ) => ({
    content,
    platformContent,
    targets: platforms.map((platform) => ({
      channelId: '1',
      platform,
      status: 'draft',
    })) as never,
  });

  it('puts captions written for the platform first, keeping order within each group', () => {
    expect(
      pickCaptions(
        [
          row('generic one'),
          row('linkedin one', ['linkedin']),
          row('generic two', ['instagram']),
          row('linkedin two', ['linkedin', 'instagram']),
        ],
        'linkedin',
      ),
    ).toEqual(['linkedin one', 'linkedin two', 'generic one', 'generic two']);
  });

  it("uses the post's own text for that platform when it has one", () => {
    expect(
      pickCaptions(
        [row('shared text', ['instagram'], { linkedin: { text: 'li text' } })],
        'linkedin',
      ),
    ).toEqual(['li text']);
  });

  it('drops blank and repeated captions, and caps the count', () => {
    const rows = [
      row(null),
      row('   '),
      row('same'),
      row('same'),
      ...Array.from({ length: 30 }, (_, i) => row(`c${i}`)),
    ];
    const out = pickCaptions(rows);
    expect(out[0]).toBe('same');
    expect(out.filter((c) => c === 'same')).toHaveLength(1);
    expect(out).toHaveLength(CAPTION_HISTORY_LIMIT);
  });
});

describe('AutocompleteContextService', () => {
  /** A db whose every select resolves to the next queued result. */
  function fakeDb(results: unknown[][]) {
    const queue = [...results];
    const chain: Record<string, unknown> = {};
    for (const m of [
      'select',
      'from',
      'innerJoin',
      'where',
      'orderBy',
      'limit',
    ]) {
      chain[m] = jest.fn(() => chain);
    }
    chain.then = (resolve: (v: unknown) => void) => resolve(queue.shift());
    return chain as unknown as DbType;
  }

  const brandVoice = {
    promptFor: jest.fn().mockResolvedValue('Be warm.'),
  } as unknown as BrandVoiceService & { promptFor: jest.Mock };

  beforeEach(() => {
    loadReplyContext.mockReset();
    brandVoice.promptFor.mockClear();
  });

  describe('suggestionsOn', () => {
    it('is on by default, off when the user turned it off, off for no user', async () => {
      expect(
        await new AutocompleteContextService(
          fakeDb([[{ preferences: {} }]]),
          brandVoice,
        ).suggestionsOn(USER),
      ).toBe(true);
      expect(
        await new AutocompleteContextService(
          fakeDb([[{ preferences: { writingSuggestions: false } }]]),
          brandVoice,
        ).suggestionsOn(USER),
      ).toBe(false);
      expect(
        await new AutocompleteContextService(
          fakeDb([[]]),
          brandVoice,
        ).suggestionsOn(USER),
      ).toBe(false);
    });
  });

  it('inbox: loads THIS conversation, scoped to the workspace', async () => {
    loadReplyContext.mockResolvedValue({
      platform: 'instagram',
      messages: Array.from({ length: 10 }, (_, i) => ({
        author: 'customer',
        text: `m${i}`,
      })),
    });
    const svc = new AutocompleteContextService(
      fakeDb([[{ text: 'my reply' }], [{ name: 'Shipping' }]]),
      brandVoice,
    );
    const ctx = await svc.load({
      surface: 'inbox',
      userId: USER,
      workspaceId: WS,
      conversationId: CONV,
    });
    expect(loadReplyContext).toHaveBeenCalledWith(expect.anything(), WS, CONV);
    expect(ctx).toEqual({
      surface: 'inbox',
      platformName: 'Instagram',
      // The last 8, oldest first.
      conversation: Array.from({ length: 8 }, (_, i) => ({
        author: 'customer',
        text: `m${i + 2}`,
      })),
      pastWriting: ['my reply'],
      savedReplyTitles: ['Shipping'],
    });
  });

  it.each(['threads', 'linkedin', 'tiktok', '', 'something_new'])(
    'inbox: a conversation on %p never reaches the model (null, nothing more read)',
    async (platform) => {
      loadReplyContext.mockResolvedValue({
        platform,
        messages: [{ author: 'customer', text: 'hi' }],
      });
      const db = fakeDb([]);
      const ctx = await new AutocompleteContextService(db, brandVoice).load({
        surface: 'inbox',
        userId: USER,
        workspaceId: WS,
        conversationId: CONV,
      });
      expect(ctx).toBeNull();
      expect(
        (db as unknown as { select: jest.Mock }).select,
      ).not.toHaveBeenCalled();
    },
  );

  it("inbox: another workspace's conversation (404) is null, not an error", async () => {
    loadReplyContext.mockRejectedValue(new NotFoundException());
    const ctx = await new AutocompleteContextService(
      fakeDb([]),
      brandVoice,
    ).load({
      surface: 'inbox',
      userId: USER,
      workspaceId: WS,
      conversationId: CONV,
    });
    expect(ctx).toBeNull();
  });

  it('inbox: no conversation id is null', async () => {
    const ctx = await new AutocompleteContextService(
      fakeDb([]),
      brandVoice,
    ).load({ surface: 'inbox', userId: USER, workspaceId: WS });
    expect(ctx).toBeNull();
    expect(loadReplyContext).not.toHaveBeenCalled();
  });

  it('composer: brand voice for the platform, captions for it first', async () => {
    const svc = new AutocompleteContextService(
      fakeDb([
        [
          { content: 'generic', platformContent: {}, targets: [] },
          {
            content: 'for linkedin',
            platformContent: {},
            targets: [{ platform: 'linkedin' }],
          },
        ],
      ]),
      brandVoice,
    );
    const ctx = await svc.load({
      surface: 'composer',
      userId: USER,
      workspaceId: WS,
      platform: 'linkedin',
    });
    expect(brandVoice.promptFor).toHaveBeenCalledWith(WS, {
      platform: 'linkedin',
      omitHashtags: true,
    });
    expect(ctx).toEqual({
      surface: 'composer',
      platformName: 'LinkedIn',
      brandVoice: 'Be warm.',
      pastWriting: ['for linkedin', 'generic'],
    });
  });

  it('composer: an unknown platform value is not used', async () => {
    const svc = new AutocompleteContextService(fakeDb([[]]), brandVoice);
    const ctx = await svc.load({
      surface: 'composer',
      userId: USER,
      workspaceId: WS,
      platform: 'made_up',
    });
    expect(brandVoice.promptFor).toHaveBeenCalledWith(WS, {
      platform: undefined,
      omitHashtags: true,
    });
    expect(ctx?.platformName).toBeUndefined();
  });

  it('maestro: the user messages, blanks dropped', async () => {
    const svc = new AutocompleteContextService(
      fakeDb([
        [{ content: ' post this ' }, { content: null }, { content: '' }],
      ]),
      brandVoice,
    );
    expect(
      await svc.load({ surface: 'maestro', userId: USER, workspaceId: WS }),
    ).toEqual({ surface: 'maestro', pastWriting: ['post this'] });
  });
});
