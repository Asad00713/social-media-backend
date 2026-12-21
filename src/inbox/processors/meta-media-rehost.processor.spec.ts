/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await, @typescript-eslint/unbound-method -- test doubles are loosely typed */

import { BadRequestException } from '@nestjs/common';
import { MetaMediaRehostProcessor } from './meta-media-rehost.processor';
import { db } from '../../drizzle/db';
import { fetchPublicMedia } from '../../common/net/public-fetch';

jest.mock('../../drizzle/db', () => ({
  db: { query: { inboxItems: { findFirst: jest.fn() } }, update: jest.fn() },
}));
jest.mock('../../common/net/public-fetch', () => ({
  ...jest.requireActual<typeof import('../../common/net/public-fetch')>(
    '../../common/net/public-fetch',
  ),
  fetchPublicMedia: jest.fn(),
}));

const findFirst = db.query.inboxItems.findFirst as unknown as jest.Mock;
const update = db.update as unknown as jest.Mock;
const fetchMedia = fetchPublicMedia as unknown as jest.Mock;

const R2_BASE = 'https://media.test/';
const IMG = 'https://scontent.test/p.jpg?oh=1';
const PDF = 'https://cdn.fbsbx.test/invoice.pdf';

function ok(bytes: number, type: string) {
  return {
    ok: true,
    status: 200,
    headers: { get: (h: string) => (h === 'content-type' ? type : null) },
    arrayBuffer: async () => new ArrayBuffer(bytes),
  };
}

const gone = { ok: false, status: 404, headers: { get: () => null } };

describe('MetaMediaRehostProcessor', () => {
  let r2: { isOwnPublicUrl: jest.Mock; uploadBuffer: jest.Mock };
  let queue: { add: jest.Mock };
  let set: jest.Mock;
  let processor: MetaMediaRehostProcessor;
  let n: number;

  const job = (attemptsMade = 0) =>
    ({
      data: { itemId: 'item-1' },
      attemptsMade,
      opts: { attempts: 3 },
    }) as any;

  /** The attachments array the job wrote, parsed from its jsonb_set SQL. */
  const written = () => {
    const chunks = set.mock.calls[0][0].metadata.queryChunks as unknown[];
    const json = chunks.find(
      (c) => typeof c === 'string' && c.startsWith('['),
    ) as string;
    return JSON.parse(json);
  };

  beforeEach(() => {
    n = 0;
    findFirst.mockReset();
    fetchMedia.mockReset();
    r2 = {
      isOwnPublicUrl: jest.fn((url: string) => url.startsWith(R2_BASE)),
      uploadBuffer: jest.fn(async ({ kind }: { kind: string }) => ({
        key: 'k',
        publicUrl: `${R2_BASE}inbox/${kind}/${++n}`,
      })),
    };
    set = jest.fn(() => ({
      where: () => ({ returning: async () => [{ id: 'item-1' }] }),
    }));
    update.mockReset().mockReturnValue({ set });
    queue = { add: jest.fn().mockResolvedValue(undefined) };
    processor = new MetaMediaRehostProcessor(r2 as any, queue as any);
  });

  function row(attachments: unknown[]) {
    findFirst.mockResolvedValue({
      id: 'item-1',
      workspaceId: 'ws-1',
      metadata: { raw: {}, attachments },
    });
  }

  it('swaps every Meta URL for its R2 copy and records the real size', async () => {
    row([
      { kind: 'image', url: IMG, name: null, size: null },
      { kind: 'file', url: PDF, name: 'invoice.pdf', size: null },
    ]);
    fetchMedia.mockImplementation(async (url: string) =>
      url === IMG ? ok(1234, 'image/jpeg') : ok(5678, 'application/pdf'),
    );

    await expect(processor.process(job())).resolves.toEqual({ rehosted: 2 });

    expect(fetchMedia).toHaveBeenCalledWith(
      IMG,
      expect.objectContaining({ maxBytes: 25 * 1024 * 1024 }),
    );
    expect(r2.uploadBuffer.mock.calls.map((c) => c[0].kind)).toEqual([
      'image',
      'file',
    ]);
    expect(r2.uploadBuffer.mock.calls[1][0].filename).toBe('invoice.pdf');
    expect(written()).toEqual([
      {
        kind: 'image',
        url: `${R2_BASE}inbox/image/1`,
        contentType: 'image/jpeg',
        name: null,
        size: 1234,
      },
      {
        kind: 'file',
        url: `${R2_BASE}inbox/file/2`,
        contentType: 'application/pdf',
        name: 'invoice.pdf',
        size: 5678,
      },
    ]);
  });

  it('files audio under the voice R2 kind', async () => {
    row([{ kind: 'audio', url: 'https://cdn.test/a.mp4' }]);
    fetchMedia.mockResolvedValue(ok(10, 'audio/mp4'));

    await processor.process(job());

    expect(r2.uploadBuffer.mock.calls[0][0].kind).toBe('voice');
  });

  it('falls back to a plain file when the media kind refuses the type', async () => {
    row([{ kind: 'video', url: 'https://cdn.test/v.3gp' }]);
    fetchMedia.mockResolvedValue(ok(10, 'video/3gpp'));
    r2.uploadBuffer.mockRejectedValueOnce(
      new BadRequestException("Content type 'video/3gpp' not allowed"),
    );

    await processor.process(job());

    expect(r2.uploadBuffer.mock.calls.map((c) => c[0].kind)).toEqual([
      'video',
      'file',
    ]);
    expect(written()[0].kind).toBe('video');
  });

  it('retries an expired URL before the last attempt', async () => {
    row([{ kind: 'image', url: IMG }]);
    fetchMedia.mockResolvedValue(gone);

    await expect(processor.process(job(0))).rejects.toThrow('404');
    expect(update).not.toHaveBeenCalled();
  });

  it('leaves an expired URL as it is on the last attempt, and does not throw', async () => {
    row([{ kind: 'image', url: IMG }]);
    fetchMedia.mockResolvedValue(gone);
    const warn = jest
      .spyOn((processor as any).logger, 'warn')
      .mockImplementation(() => undefined);

    await expect(processor.process(job(2))).resolves.toEqual({ rehosted: 0 });

    expect(update).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('404'));
  });

  it('keeps the files it did copy when another one fails, then retries', async () => {
    row([
      { kind: 'image', url: IMG },
      { kind: 'file', url: PDF },
    ]);
    fetchMedia.mockImplementation(async (url: string) =>
      url === IMG ? ok(9, 'image/jpeg') : gone,
    );

    await expect(processor.process(job(0))).rejects.toThrow('404');

    const [img, pdf] = written();
    expect(img.url).toBe(`${R2_BASE}inbox/image/1`);
    expect(pdf.url).toBe(PDF);
  });

  it('is a no-op for a row already on R2', async () => {
    row([{ kind: 'image', url: `${R2_BASE}inbox/images/ws-1/system/1-a.jpg` }]);

    await expect(processor.process(job())).resolves.toEqual({ rehosted: 0 });

    expect(fetchMedia).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  describe('when the row changed while the job ran', () => {
    /** The patch matches nothing; the re-read row has `after`. */
    function rewrittenTo(after: unknown[]) {
      set.mockReturnValue({ where: () => ({ returning: async () => [] }) });
      findFirst
        .mockResolvedValueOnce({
          id: 'item-1',
          workspaceId: 'ws-1',
          metadata: { attachments: [{ kind: 'image', url: IMG }] },
        })
        .mockResolvedValueOnce({
          id: 'item-1',
          workspaceId: 'ws-1',
          metadata: { attachments: after },
        });
      fetchMedia.mockResolvedValue(ok(9, 'image/jpeg'));
    }

    const jobWith = (data: Record<string, unknown>) =>
      ({
        data: { itemId: 'item-1', ...data },
        attemptsMade: 0,
        opts: { attempts: 3 },
      }) as any;

    it('queues a fresh rehost when its files are still on Meta', async () => {
      rewrittenTo([{ kind: 'image', url: 'https://scontent.test/p.jpg?oh=2' }]);

      await processor.process(job());

      expect(queue.add).toHaveBeenCalledTimes(1);
      expect(queue.add).toHaveBeenCalledWith(
        'rehost',
        { itemId: 'item-1', reenqueue: 1 },
        expect.objectContaining({
          // The running job still holds the plain id.
          jobId: 'meta-dm-media-item-1-r1',
          attempts: 3,
          backoff: { type: 'exponential', delay: 60_000 },
        }),
      );
    });

    it('counts up from the job it runs in', async () => {
      rewrittenTo([{ kind: 'image', url: 'https://scontent.test/p.jpg?oh=2' }]);

      await processor.process(jobWith({ reenqueue: 1 }));

      expect(queue.add).toHaveBeenCalledWith(
        'rehost',
        { itemId: 'item-1', reenqueue: 2 },
        expect.objectContaining({ jobId: 'meta-dm-media-item-1-r2' }),
      );
    });

    it('queues nothing when the newer files are already on R2', async () => {
      rewrittenTo([{ kind: 'image', url: `${R2_BASE}inbox/image/9` }]);

      await processor.process(job());

      expect(queue.add).not.toHaveBeenCalled();
    });

    it('stops after two fresh jobs, with a warning', async () => {
      rewrittenTo([{ kind: 'image', url: 'https://scontent.test/p.jpg?oh=2' }]);
      const warn = jest
        .spyOn((processor as any).logger, 'warn')
        .mockImplementation(() => undefined);

      await processor.process(jobWith({ reenqueue: 2 }));

      expect(queue.add).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('item-1'));
    });
  });

  it('is a no-op for a deleted row', async () => {
    findFirst.mockResolvedValue(undefined);

    await expect(processor.process(job())).resolves.toEqual({ rehosted: 0 });
    expect(fetchMedia).not.toHaveBeenCalled();
  });
});
