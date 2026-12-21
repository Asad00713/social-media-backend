// No real request may leave a test: undici's fetch is stubbed as well.
jest.mock('undici', () => ({
  ...jest.requireActual<typeof import('undici')>('undici'),
  fetch: jest.fn(() =>
    Promise.reject(new Error('undici fetch is stubbed in this spec')),
  ),
}));

import { ConfigService } from '@nestjs/config';
import { MastodonService } from './mastodon.service';
import type { ResolvedChannel } from '../../inbox/adapters/inbox-adapter.interface';

jest.mock('../../common/net/public-fetch', () => ({
  ...jest.requireActual<typeof import('../../common/net/public-fetch')>(
    '../../common/net/public-fetch',
  ),
  fetchPublic: (url: string, init?: RequestInit) => global.fetch(url, init),
}));

/**
 * Mastodon takes at most four media per status. A DM with more must go out as
 * several statuses in one thread, never with the rest silently dropped.
 */
describe('MastodonService.sendDirectMessageWithAttachments — more than four files', () => {
  const channel = {
    platformAccountId: 'me',
    accessToken: 'tok',
    metadata: { instanceUrl: 'https://m.test' },
  } as unknown as ResolvedChannel;

  let service: MastodonService;
  let statuses: Array<Record<string, unknown>>;

  beforeEach(() => {
    service = new MastodonService({
      get: () => undefined,
    } as unknown as ConfigService);
    jest
      .spyOn(
        service as unknown as {
          findConversationById: () => Promise<unknown>;
        },
        'findConversationById',
      )
      .mockResolvedValue({
        id: 'c1',
        unread: false,
        accounts: [{ id: 'friend', acct: 'friend@m.test', username: 'friend' }],
        last_status: { id: 'last-in', created_at: '2026-12-20T10:00:00Z' },
      });
    let n = 0;
    jest
      .spyOn(service, 'uploadMedia')
      .mockImplementation((_i, _t, url) =>
        Promise.resolve({ id: `media:${url}` } as never),
      );
    statuses = [];
    global.fetch = jest.fn((_url: string, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string) as Record<string, unknown>;
      statuses.push(body);
      n += 1;
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            id: `s${n}`,
            content: `<p>${String(body.status)}</p>`,
            created_at: '2026-12-20T10:01:00Z',
          }),
        text: () => Promise.resolve(''),
      } as Response);
    }) as unknown as typeof fetch;
  });

  const files = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      url: `https://r2/${i + 1}.jpg`,
      contentType: 'image/jpeg',
    }));

  it('sends four files or fewer in one status, as before', async () => {
    await service.sendDirectMessageWithAttachments(
      channel,
      'c1',
      'hello',
      files(4),
    );
    expect(statuses).toHaveLength(1);
    expect(statuses[0].media_ids).toHaveLength(4);
  });

  it('sends six files as two statuses in the same thread, nothing dropped', async () => {
    const res = await service.sendDirectMessageWithAttachments(
      channel,
      'c1',
      'hello',
      files(6),
    );

    expect(statuses).toHaveLength(2);
    expect(statuses[0]).toEqual(
      expect.objectContaining({
        status: '@friend@m.test hello',
        visibility: 'direct',
        in_reply_to_id: 'last-in',
        media_ids: [1, 2, 3, 4].map((i) => `media:https://r2/${i}.jpg`),
      }),
    );
    // The rest follow as a reply to the first, to the same people, with no
    // repeat of the text.
    expect(statuses[1]).toEqual(
      expect.objectContaining({
        status: '@friend@m.test',
        visibility: 'direct',
        in_reply_to_id: 's1',
        media_ids: [5, 6].map((i) => `media:https://r2/${i}.jpg`),
      }),
    );
    // The message the inbox keeps is the one with the text.
    expect(res.platformItemId).toBe('s1');
  });

  it('says how many files went when a later status is refused', async () => {
    const ok = global.fetch as jest.Mock;
    const real = ok.getMockImplementation()!;
    ok.mockImplementation((url: string, init?: RequestInit) =>
      statuses.length === 1
        ? Promise.resolve({
            ok: false,
            text: () => Promise.resolve('429 Too many requests'),
          } as Response)
        : (real(url, init) as Promise<Response>),
    );
    await expect(
      service.sendDirectMessageWithAttachments(channel, 'c1', 'hi', files(6)),
    ).rejects.toThrow(
      'Mastodon sent the message with 4 of 6 files, then refused the rest: 429 Too many requests',
    );
  });

  it('uploads every file before posting any status, so a bad file sends nothing', async () => {
    (service.uploadMedia as jest.Mock).mockImplementation(
      (_i: string, _t: string, url: string) =>
        url.endsWith('/6.jpg')
          ? Promise.reject(new Error('422 not supported'))
          : Promise.resolve({ id: `media:${url}` }),
    );
    await expect(
      service.sendDirectMessageWithAttachments(channel, 'c1', 'hi', files(6)),
    ).rejects.toThrow(/422/);
    expect(statuses).toHaveLength(0);
  });

  it('a reply answers the chosen status on the first status, and chains the rest', async () => {
    await service.sendDirectMessageWithAttachments(
      channel,
      'c1',
      'hi',
      files(6),
      {
        inReplyToId: 'chosen',
      },
    );
    expect(statuses.map((b) => b.in_reply_to_id)).toEqual(['chosen', 's1']);
  });

  it('a text reply answers the chosen status, not the last one', async () => {
    await service.sendDirectMessage(channel, 'c1', 'hi', {
      inReplyToId: 'chosen',
    });
    expect(statuses[0].in_reply_to_id).toBe('chosen');
  });

  it('a text without a chosen status still answers the last one', async () => {
    await service.sendDirectMessage(channel, 'c1', 'hi');
    expect(statuses[0].in_reply_to_id).toBe('last-in');
  });
});

/**
 * A chosen parent can be deleted on the server without us knowing. Mastodon
 * then refuses the reply (404, or 422 when it is no longer visible), so the
 * message answers the conversation's last status instead — once, and only
 * when the first post did not go out.
 */
describe('MastodonService DM reply to a status the server no longer has', () => {
  const channel = {
    platformAccountId: 'me',
    accessToken: 'tok',
    metadata: { instanceUrl: 'https://m.test' },
  } as unknown as ResolvedChannel;

  let service: MastodonService;
  let posts: Array<Record<string, unknown>>;
  /** HTTP status the server answers for a reply to each parent id. */
  let refuse: Record<string, number>;

  beforeEach(() => {
    service = new MastodonService({
      get: () => undefined,
    } as unknown as ConfigService);
    jest.spyOn(service['logger'], 'error').mockImplementation(() => undefined);
    jest.spyOn(service['logger'], 'warn').mockImplementation(() => undefined);
    jest
      .spyOn(
        service as unknown as {
          findConversationById: () => Promise<unknown>;
        },
        'findConversationById',
      )
      .mockResolvedValue({
        id: 'c1',
        unread: false,
        accounts: [{ id: 'friend', acct: 'friend@m.test', username: 'friend' }],
        last_status: { id: 'last-in', created_at: '2026-12-20T10:00:00Z' },
      });
    jest
      .spyOn(service, 'uploadMedia')
      .mockImplementation((_i, _t, url) =>
        Promise.resolve({ id: `media:${url}` } as never),
      );
    posts = [];
    refuse = {};
    global.fetch = jest.fn((_url: string, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string) as Record<string, unknown>;
      posts.push(body);
      const status = refuse[String(body.in_reply_to_id)];
      if (status) {
        return Promise.resolve({
          ok: false,
          status,
          text: () => Promise.resolve(`{"error":"HTTP ${status}"}`),
        } as Response);
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            id: `s${posts.length}`,
            content: `<p>${String(body.status)}</p>`,
            created_at: '2026-12-20T10:01:00Z',
          }),
        text: () => Promise.resolve(''),
      } as Response);
    }) as unknown as typeof fetch;
  });

  const oneFile = [{ url: 'https://r2/1.jpg', contentType: 'image/jpeg' }];

  describe.each([
    [
      'a text',
      (opts?: { inReplyToId?: string }) =>
        service.sendDirectMessage(channel, 'c1', 'hi', opts),
    ],
    [
      'a file',
      (opts?: { inReplyToId?: string }) =>
        service.sendDirectMessageWithAttachments(
          channel,
          'c1',
          'hi',
          oneFile,
          opts,
        ),
    ],
  ])('%s', (_name, send) => {
    it.each([404, 422])(
      'answers the last status when the chosen one is refused with %i',
      async (status) => {
        refuse.chosen = status;
        const res = await send({ inReplyToId: 'chosen' });
        expect(posts.map((b) => b.in_reply_to_id)).toEqual([
          'chosen',
          'last-in',
        ]);
        expect(posts[1]).toEqual(
          expect.objectContaining({
            status: '@friend@m.test hi',
            visibility: 'direct',
          }),
        );
        expect(res.platformItemId).toBe('s2');
      },
    );

    it('does not retry any other refusal', async () => {
      refuse.chosen = 500;
      await expect(send({ inReplyToId: 'chosen' })).rejects.toThrow(/500/);
      expect(posts).toHaveLength(1);
    });

    it('posts once when the reply goes out', async () => {
      const res = await send({ inReplyToId: 'chosen' });
      expect(posts.map((b) => b.in_reply_to_id)).toEqual(['chosen']);
      expect(res.platformItemId).toBe('s1');
    });

    it('does not retry when no status was chosen', async () => {
      refuse['last-in'] = 404;
      await expect(send()).rejects.toThrow(/404/);
      expect(posts).toHaveLength(1);
    });
  });
});
