/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/unbound-method -- test doubles are loosely typed */

import {
  MetaDmMediaService,
  inboxR2KindOf,
  isOnOurR2,
  metaWebhookAttachments,
} from './meta-dm-media.service';
import { db } from '../../drizzle/db';

jest.mock('../../drizzle/db', () => ({
  db: { query: { inboxItems: { findFirst: jest.fn() } } },
}));

const findFirst = db.query.inboxItems.findFirst as unknown as jest.Mock;

/** Our R2 public base in these tests. */
const R2_BASE = 'https://media.test/';

function fakeR2() {
  return {
    isOwnPublicUrl: jest.fn((url: string) => url.startsWith(R2_BASE)),
    uploadBuffer: jest.fn(),
  };
}

describe('metaWebhookAttachments', () => {
  it('keeps image, video, audio and file, in order', () => {
    expect(
      metaWebhookAttachments({
        attachments: [
          { type: 'image', payload: { url: 'https://cdn.test/p.jpg' } },
          {
            type: 'file',
            payload: { url: 'https://cdn.test/f.pdf', name: 'f.pdf' },
          },
          { type: 'video', payload: { url: 'https://cdn.test/v.mp4' } },
          { type: 'audio', payload: { url: 'https://cdn.test/a.mp4' } },
        ],
      }),
    ).toEqual([
      { kind: 'image', url: 'https://cdn.test/p.jpg', name: null, size: null },
      {
        kind: 'file',
        url: 'https://cdn.test/f.pdf',
        name: 'f.pdf',
        size: null,
      },
      { kind: 'video', url: 'https://cdn.test/v.mp4', name: null, size: null },
      { kind: 'audio', url: 'https://cdn.test/a.mp4', name: null, size: null },
    ]);
  });

  it('drops stickers, shares, story mentions, fallbacks and templates', () => {
    expect(
      metaWebhookAttachments({
        attachments: [
          { type: 'sticker', payload: { url: 'https://cdn.test/s.png' } },
          // Messenger's thumbs-up: an image that is really a sticker.
          {
            type: 'image',
            payload: {
              url: 'https://cdn.test/like.png',
              sticker_id: 369239263222822,
            },
          },
          { type: 'share', payload: { url: 'https://instagram.test/p/1' } },
          { type: 'story_mention', payload: { url: 'https://cdn.test/st' } },
          { type: 'fallback', payload: { url: 'https://example.test' } },
          { type: 'template', payload: { template_type: 'generic' } },
          { type: 'image', payload: {} },
        ],
      }),
    ).toEqual([]);
  });

  it('returns nothing for a text-only message', () => {
    expect(metaWebhookAttachments({ mid: 'm_1', text: 'hi' })).toEqual([]);
  });
});

describe('MetaDmMediaService.upsertKeepingMedia', () => {
  const ref = { workspaceId: 'ws-1', channelId: 7, platformItemId: 'm_1' };
  const foreign = [{ kind: 'image' as const, url: 'https://cdn.test/p.jpg' }];
  let queue: { add: jest.Mock };
  let service: MetaDmMediaService;

  beforeEach(() => {
    findFirst.mockReset().mockResolvedValue(undefined);
    queue = { add: jest.fn().mockResolvedValue(undefined) };
    service = new MetaDmMediaService(queue as any, fakeR2() as any);
  });

  it('stores a new message with its files and queues one rehost job', async () => {
    const upsert = jest.fn().mockResolvedValue({ id: 'item-1' });

    await service.upsertKeepingMedia(ref, foreign, upsert);

    expect(upsert).toHaveBeenCalledWith(foreign);
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith(
      'rehost',
      { itemId: 'item-1' },
      expect.objectContaining({
        jobId: 'meta-dm-media-item-1',
        attempts: 3,
        // A minute, then two: a short CDN outage must not end in Meta's
        // expiring URL for good.
        backoff: { type: 'exponential', delay: 60_000 },
      }),
    );
  });

  it('keeps the stored files of a row that already has them', async () => {
    findFirst.mockResolvedValue({
      id: 'item-1',
      metadata: { attachments: [{ kind: 'image', url: `${R2_BASE}x.jpg` }] },
    });
    const upsert = jest.fn().mockResolvedValue(null);

    await service.upsertKeepingMedia(ref, foreign, upsert);

    expect(upsert).toHaveBeenCalledWith(undefined);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('queues the existing row when it gains its files on a re-upsert', async () => {
    findFirst.mockResolvedValue({ id: 'item-9', metadata: { raw: {} } });
    const upsert = jest.fn().mockResolvedValue(null);

    await service.upsertKeepingMedia(ref, foreign, upsert);

    expect(upsert).toHaveBeenCalledWith(foreign);
    expect(queue.add.mock.calls[0][1]).toEqual({ itemId: 'item-9' });
  });

  it('queues nothing when every file is already on R2', async () => {
    const upsert = jest.fn().mockResolvedValue({ id: 'item-1' });

    await service.upsertKeepingMedia(
      ref,
      [{ kind: 'file', url: `${R2_BASE}f.pdf` }],
      upsert,
    );

    expect(queue.add).not.toHaveBeenCalled();
  });

  it('skips the lookup for a message without files', async () => {
    const upsert = jest.fn().mockResolvedValue({ id: 'item-1' });

    await service.upsertKeepingMedia(ref, [], upsert);

    expect(findFirst).not.toHaveBeenCalled();
    expect(upsert).toHaveBeenCalledWith(undefined);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('still stores the message when the queue is down', async () => {
    queue.add.mockRejectedValue(new Error('redis down'));
    const upsert = jest.fn().mockResolvedValue({ id: 'item-1' });

    await expect(
      service.upsertKeepingMedia(ref, foreign, upsert),
    ).resolves.toEqual({ id: 'item-1' });
  });
});

describe('inboxR2KindOf', () => {
  const r2 = {
    isOwnPublicUrl: jest.fn(
      (url: string, kind: string, workspaceId?: string) =>
        workspaceId === 'w1' && url.startsWith(`${R2_BASE}${kind}/`),
    ),
  };

  it('names the inbox kind whose folder holds the URL, scoped to the workspace', () => {
    expect(inboxR2KindOf(r2 as never, `${R2_BASE}file/a.pdf`, 'w1')).toBe(
      'file',
    );
    expect(inboxR2KindOf(r2 as never, `${R2_BASE}voice/a.ogg`, 'w1')).toBe(
      'voice',
    );
    expect(isOnOurR2(r2 as never, `${R2_BASE}video/a.mp4`, 'w1')).toBe(true);
  });

  it('is null for another workspace, a non-inbox kind, or a URL elsewhere', () => {
    expect(inboxR2KindOf(r2 as never, `${R2_BASE}file/a.pdf`, 'w2')).toBeNull();
    expect(
      inboxR2KindOf(r2 as never, `${R2_BASE}avatar/a.png`, 'w1'),
    ).toBeNull();
    expect(
      inboxR2KindOf(r2 as never, 'https://res.cloudinary.com/a.pdf', 'w1'),
    ).toBeNull();
    expect(
      isOnOurR2(r2 as never, 'https://res.cloudinary.com/a.pdf', 'w1'),
    ).toBe(false);
  });
});
