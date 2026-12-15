import {
  BadRequestException,
  ConflictException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { crc32, deflateSync } from 'zlib';
import type {
  CloudinaryService,
  UploadResult,
} from '../../media/cloudinary.service';
import type { CloudflareR2Service } from '../../media/cloudflare-r2.service';
import {
  fetchPublicMedia,
  UnsafeMediaUrlError,
} from '../../common/net/public-fetch';
import { DocumentNeedsR2Exception, StorageFullException } from '../lib/storage';
import {
  LibraryIngestService,
  REMOTE_MEDIA_MAX_BYTES,
  REMOTE_MEDIA_TIMEOUT_MS,
  THUMBNAIL_MAX_BYTES,
} from './library-ingest.service';
import type { MediaItemService } from './media-item.service';
import type { StorageQuotaService } from './storage-quota.service';

jest.mock('../../common/net/public-fetch', () => {
  const actual = jest.requireActual<
    typeof import('../../common/net/public-fetch')
  >('../../common/net/public-fetch');
  return { ...actual, fetchPublicMedia: jest.fn() };
});
const mockedFetch = fetchPublicMedia as unknown as jest.Mock;

const WS = 'ws-1';
const USER = 'user-1';
const R2_BASE = 'https://pub.r2.dev';

/** What Cloudinary answered for a (legacy-path) video upload. */
const videoUpload: UploadResult = {
  publicId: 'library/ws-1/v',
  url: 'http://x/v.mp4',
  secureUrl: 'https://x/v.mp4',
  format: 'mp4',
  resourceType: 'video',
  bytes: 64,
  duration: 3,
};

/**
 * A real, decodable PNG of `width` x `height`, built by hand (sync, so it can
 * sit in `it.each` tables). Pictures are now read with sharp, so a fixture
 * standing in for "a valid upload" has to really decode.
 */
function png(width = 3, height = 2): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 200)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const buffer = png();
const pngBase64 = buffer.toString('base64');

/** A PNG of exactly `bytes` length: a real image, then padding. */
function sizedPng(bytes: number): Buffer {
  const out = Buffer.alloc(bytes);
  buffer.copy(out, 0, 0, Math.min(buffer.length, bytes));
  return out;
}

/** An MP4 header: the sniffer calls it a video. */
const mp4 = (() => {
  const b = Buffer.alloc(64);
  b.writeUInt32BE(64, 0);
  b.write('ftyp', 4, 'latin1');
  b.write('isom', 8, 'latin1');
  return b;
})();

function make() {
  const order: string[] = [];
  const cloudinary = {
    uploadFromBuffer: jest.fn<Promise<UploadResult>, unknown[]>(() => {
      order.push('upload');
      return Promise.resolve(videoUpload);
    }),
    delete: jest.fn().mockResolvedValue(true),
  };
  let n = 0;
  const r2 = {
    uploadBuffer: jest.fn(
      (input: { kind: string; workspaceId: string; contentType: string }) => {
        order.push('upload');
        n += 1;
        const prefix =
          input.kind === 'composer-thumbnail'
            ? 'composer/thumbs'
            : 'composer/images';
        const key = `${prefix}/${input.workspaceId}/system/170000000000${n}-${'a'.repeat(24)}.png`;
        return Promise.resolve({ key, publicUrl: `${R2_BASE}/${key}` });
      },
    ),
  };
  const quota = {
    assertCanStore: jest.fn(() => {
      order.push('quota');
      return Promise.resolve({ used: 0, limit: 100 });
    }),
  };
  const item = { id: 'item-1' };
  const mediaItems = {
    assertMediaFolder: jest.fn(() => {
      order.push('folder');
      return Promise.resolve();
    }),
    createFromUpload: jest.fn<Promise<unknown>, unknown[]>(() => {
      order.push('create');
      return Promise.resolve(item);
    }),
  };
  const service = new LibraryIngestService(
    cloudinary as unknown as CloudinaryService,
    r2 as unknown as CloudflareR2Service,
    quota as unknown as StorageQuotaService,
    mediaItems as unknown as MediaItemService,
  );
  return { service, cloudinary, r2, quota, mediaItems, item, order };
}

/** A 200 answer carrying `body`, as fetchPublicMedia returns it. */
function answer(body: Buffer, contentType = 'image/png'): Response {
  return new Response(new Uint8Array(body), {
    status: 200,
    headers: { 'content-type': contentType },
  });
}

beforeEach(() => mockedFetch.mockReset());

describe('LibraryIngestService', () => {
  describe('every new picture goes to R2, never Cloudinary', () => {
    it('upload/file: a picture is stored on R2 with its real size', async () => {
      const { service, r2, cloudinary, mediaItems } = make();
      const res = await service.ingestBuffer({
        workspaceId: WS,
        userId: USER,
        buffer: png(40, 30),
        originalName: 'summer.launch.png',
        mimeType: 'image/png',
      });
      expect(r2.uploadBuffer).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'composer-image',
          workspaceId: WS,
          contentType: 'image/png',
        }),
      );
      expect(cloudinary.uploadFromBuffer).not.toHaveBeenCalled();
      const stored = await (r2.uploadBuffer.mock.results[0].value as Promise<{
        key: string;
      }>);
      expect(res.upload).toMatchObject({
        storageProvider: 'r2',
        publicId: stored.key,
        secureUrl: `${R2_BASE}/${stored.key}`,
        url: `${R2_BASE}/${stored.key}`,
        format: 'png',
        resourceType: 'image',
        width: 40,
        height: 30,
        bytes: png(40, 30).length,
      });
      expect(mediaItems.createFromUpload).toHaveBeenCalledWith(
        WS,
        USER,
        res.upload,
        expect.objectContaining({
          name: 'summer.launch',
          mimeType: 'image/png',
        }),
      );
    });

    it('upload/base64: a picture is stored on R2', async () => {
      const { service, r2, cloudinary } = make();
      await service.ingestBase64({
        workspaceId: WS,
        userId: USER,
        data: `data:image/png;base64,${pngBase64}`,
      });
      expect(r2.uploadBuffer).toHaveBeenCalledTimes(1);
      const arg = r2.uploadBuffer.mock.calls[0][0] as unknown as {
        buffer: Buffer;
      };
      expect(arg.buffer.equals(buffer)).toBe(true);
      expect(cloudinary.uploadFromBuffer).not.toHaveBeenCalled();
    });

    it('upload/url: the server downloads the picture and stores it on R2', async () => {
      const { service, r2, cloudinary, mediaItems } = make();
      mockedFetch.mockResolvedValue(answer(buffer));
      const res = await service.ingestRemoteUrl({
        workspaceId: WS,
        userId: USER,
        url: 'https://images.test/path/team%20photo.png?w=200',
        tags: ['t'],
      });
      expect(mockedFetch).toHaveBeenCalledWith(
        'https://images.test/path/team%20photo.png?w=200',
        expect.objectContaining({
          httpsOnly: true,
          maxBytes: REMOTE_MEDIA_MAX_BYTES,
          signal: expect.any(AbortSignal),
        }),
      );
      expect(r2.uploadBuffer).toHaveBeenCalledTimes(1);
      expect(cloudinary.uploadFromBuffer).not.toHaveBeenCalled();
      expect(res.upload.storageProvider).toBe('r2');
      expect(mediaItems.createFromUpload).toHaveBeenCalledWith(
        WS,
        USER,
        res.upload,
        expect.objectContaining({ name: 'team photo', tags: ['t'] }),
      );
    });

    it('a poster frame goes to R2 under the poster prefix, with no item', async () => {
      const { service, r2, cloudinary, mediaItems } = make();
      const res = await service.ingestBuffer({
        workspaceId: WS,
        userId: USER,
        buffer,
        resourceType: 'video',
        purpose: 'thumbnail',
      });
      expect(r2.uploadBuffer).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'composer-thumbnail' }),
      );
      expect(res.libraryItem).toBeNull();
      expect(res.upload.resourceType).toBe('image');
      expect(cloudinary.uploadFromBuffer).not.toHaveBeenCalled();
      expect(mediaItems.createFromUpload).not.toHaveBeenCalled();
    });

    it('a poster that is a video is refused, nothing stored', async () => {
      const { service, r2, cloudinary } = make();
      await expect(
        service.ingestBuffer({
          workspaceId: WS,
          userId: USER,
          buffer: mp4,
          purpose: 'thumbnail',
        }),
      ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
      expect(cloudinary.uploadFromBuffer).not.toHaveBeenCalled();
    });

    it('bytes with a PNG signature that do not decode are refused before storing', async () => {
      const { service, r2, quota } = make();
      const fake = sizedPng(400);
      fake.fill(7, 20);
      await expect(
        service.ingestBuffer({ workspaceId: WS, userId: USER, buffer: fake }),
      ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
      expect(quota.assertCanStore).not.toHaveBeenCalled();
    });

    it('the stored type is what the bytes are, not what the client said', async () => {
      const { service, r2, mediaItems } = make();
      await service.ingestBuffer({
        workspaceId: WS,
        userId: USER,
        buffer,
        mimeType: 'application/octet-stream',
      });
      expect(r2.uploadBuffer).toHaveBeenCalledWith(
        expect.objectContaining({ contentType: 'image/png' }),
      );
      expect(mediaItems.createFromUpload).toHaveBeenCalledWith(
        WS,
        USER,
        expect.anything(),
        expect.objectContaining({ mimeType: 'image/png' }),
      );
    });
  });

  describe('upload/url downloads safely', () => {
    it('refuses a plain http link before any request', async () => {
      const { service, r2 } = make();
      await expect(
        service.ingestRemoteUrl({
          workspaceId: WS,
          userId: USER,
          url: 'http://images.test/a.png',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mockedFetch).not.toHaveBeenCalled();
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
    });

    it('a private or refused target is a 400, nothing stored', async () => {
      const { service, r2 } = make();
      mockedFetch.mockRejectedValue(new UnsafeMediaUrlError('refused'));
      await expect(
        service.ingestRemoteUrl({
          workspaceId: WS,
          userId: USER,
          url: 'https://169.254.169.254.nip.io/a.png',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
    });

    it('a body over the cap is a 413', async () => {
      const { service } = make();
      mockedFetch.mockRejectedValue(
        new UnsafeMediaUrlError('big', 'too_large'),
      );
      await expect(
        service.ingestRemoteUrl({
          workspaceId: WS,
          userId: USER,
          url: 'https://images.test/huge.png',
        }),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);
    });

    it('a body that passes the cap while streaming is a 413', async () => {
      const { service } = make();
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new UnsafeMediaUrlError('big', 'too_large'));
        },
      });
      mockedFetch.mockResolvedValue(new Response(stream, { status: 200 }));
      await expect(
        service.ingestRemoteUrl({
          workspaceId: WS,
          userId: USER,
          url: 'https://images.test/huge.png',
        }),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);
    });

    it('a non-2xx answer is a 400 that says the link could not be read', async () => {
      const { service, r2 } = make();
      mockedFetch.mockResolvedValue(new Response('no', { status: 404 }));
      await expect(
        service.ingestRemoteUrl({
          workspaceId: WS,
          userId: USER,
          url: 'https://images.test/gone.png',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
    });

    it('a timeout is a 400, nothing stored', async () => {
      const { service, r2 } = make();
      mockedFetch.mockRejectedValue(
        Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
      );
      await expect(
        service.ingestRemoteUrl({
          workspaceId: WS,
          userId: USER,
          url: 'https://images.test/slow.png',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
      expect(REMOTE_MEDIA_TIMEOUT_MS).toBeGreaterThan(0);
    });

    it('a downloaded SVG is refused before storing', async () => {
      const { service, r2 } = make();
      mockedFetch.mockResolvedValue(
        answer(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')),
      );
      await expect(
        service.ingestRemoteUrl({
          workspaceId: WS,
          userId: USER,
          url: 'https://example.com/logo',
        }),
      ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
    });

    it('downloaded PDF bytes are refused as a document before storing', async () => {
      const { service, r2, cloudinary } = make();
      mockedFetch.mockResolvedValue(
        answer(Buffer.from('%PDF-1.7 ...'), 'application/pdf'),
      );
      await expect(
        service.ingestRemoteUrl({
          workspaceId: WS,
          userId: USER,
          url: 'https://example.com/download?id=7',
        }),
      ).rejects.toBeInstanceOf(DocumentNeedsR2Exception);
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
      expect(cloudinary.uploadFromBuffer).not.toHaveBeenCalled();
    });

    it('downloads at most two links at once: a burst queues, it does not stack 100 MB buffers', async () => {
      const { service } = make();
      const releases: (() => void)[] = [];
      mockedFetch.mockImplementation(
        () =>
          new Promise<Response>((resolve) =>
            releases.push(() => resolve(answer(buffer))),
          ),
      );
      const runs = [1, 2, 3, 4].map((n) =>
        service.ingestRemoteUrl({
          workspaceId: WS,
          userId: USER,
          url: `https://images.test/${n}.png`,
        }),
      );
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      expect(mockedFetch).toHaveBeenCalledTimes(2);
      // Release each download as it is asked for, until all four have run
      // (a slot frees only once sharp has finished with the picture before).
      for (let released = 0; released < 4; ) {
        const next = releases.shift();
        if (next) {
          next();
          released += 1;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      await Promise.all(runs);
      expect(mockedFetch).toHaveBeenCalledTimes(4);
    });

    it('checks the real downloaded size against storage', async () => {
      const { service, quota } = make();
      mockedFetch.mockResolvedValue(answer(buffer));
      await service.ingestRemoteUrl({
        workspaceId: WS,
        userId: USER,
        url: 'https://images.test/a.png',
      });
      expect(quota.assertCanStore).toHaveBeenNthCalledWith(1, WS, 1);
      expect(quota.assertCanStore).toHaveBeenLastCalledWith(WS, buffer.length);
    });
  });

  describe('videos the server receives stay on the Cloudinary path', () => {
    it('upload/file: a video goes to Cloudinary at library/<ws>/<uuid>', async () => {
      const { service, cloudinary, r2 } = make();
      await service.ingestBuffer({
        workspaceId: WS,
        userId: USER,
        buffer: mp4,
        resourceType: 'video',
      });
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
      const opts = cloudinary.uploadFromBuffer.mock.calls[0][1] as Record<
        string,
        unknown
      >;
      expect(opts.publicId).toMatch(
        /^library\/ws-1\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
      expect(opts.folder).toBeUndefined();
      expect(opts.resourceType).toBe('video');
    });

    it('upload/url: a downloaded video goes to Cloudinary from the bytes', async () => {
      const { service, cloudinary, r2 } = make();
      mockedFetch.mockResolvedValue(answer(mp4, 'video/mp4'));
      await service.ingestRemoteUrl({
        workspaceId: WS,
        userId: USER,
        url: 'https://videos.test/clip.mp4',
      });
      expect(cloudinary.uploadFromBuffer).toHaveBeenCalledTimes(1);
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
    });

    it('upload/base64 accepts a video, whose brand sits at offset 8', async () => {
      const { service, cloudinary } = make();
      await service.ingestBase64({
        workspaceId: WS,
        userId: USER,
        data: mp4.toString('base64'),
        resourceType: 'video',
      });
      expect(cloudinary.uploadFromBuffer).toHaveBeenCalledTimes(1);
    });

    it('each video gets a fresh location; caller folder and public id ignored', async () => {
      const { service, cloudinary } = make();
      const stray = {
        folder: 'social-media',
        publicId: 'library/other/victim',
      };
      const run = () =>
        service.ingestBuffer({
          workspaceId: WS,
          userId: USER,
          buffer: mp4,
          ...stray,
        } as never);
      await run();
      await run();
      const [a, b] = cloudinary.uploadFromBuffer.mock.calls.map(
        (c) => (c[1] as Record<string, unknown>).publicId,
      );
      expect(a).not.toBe('library/other/victim');
      expect(a).not.toBe(b);
    });

    it('a stored format Cloudinary does not allow is deleted and refused', async () => {
      const { service, cloudinary } = make();
      cloudinary.uploadFromBuffer.mockResolvedValue({
        ...videoUpload,
        format: 'flv',
      });
      await expect(
        service.ingestBuffer({ workspaceId: WS, userId: USER, buffer: mp4 }),
      ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
      expect(cloudinary.delete).toHaveBeenCalledWith(
        videoUpload.publicId,
        'video',
      );
    });

    it('a PDF Cloudinary stored is deleted and refused', async () => {
      const { service, cloudinary } = make();
      cloudinary.uploadFromBuffer.mockResolvedValue({
        ...videoUpload,
        publicId: 'library/ws-1/u1',
        format: 'pdf',
        resourceType: 'image',
      });
      await expect(
        service.ingestBuffer({ workspaceId: WS, userId: USER, buffer: mp4 }),
      ).rejects.toBeInstanceOf(DocumentNeedsR2Exception);
      expect(cloudinary.delete).toHaveBeenCalledWith(
        'library/ws-1/u1',
        'image',
      );
    });

    it('a failed delete still refuses', async () => {
      const { service, cloudinary } = make();
      cloudinary.uploadFromBuffer.mockResolvedValue({
        ...videoUpload,
        format: 'pdf',
      });
      cloudinary.delete.mockRejectedValue(new Error('down'));
      await expect(
        service.ingestBuffer({ workspaceId: WS, userId: USER, buffer: mp4 }),
      ).rejects.toBeInstanceOf(DocumentNeedsR2Exception);
    });

    it('an existing asset Cloudinary returned is refused but not deleted', async () => {
      const { service, cloudinary } = make();
      cloudinary.uploadFromBuffer.mockResolvedValue({
        ...videoUpload,
        format: 'pdf',
        existing: true,
      });
      await expect(
        service.ingestBuffer({ workspaceId: WS, userId: USER, buffer: mp4 }),
      ).rejects.toBeInstanceOf(DocumentNeedsR2Exception);
      expect(cloudinary.delete).not.toHaveBeenCalled();
    });
  });

  it('refuses before uploading when storage is full', async () => {
    const { service, quota, cloudinary, r2, mediaItems } = make();
    quota.assertCanStore.mockRejectedValue(
      new StorageFullException({ used: 100, limit: 100 }),
    );
    await expect(
      service.ingestBuffer({ workspaceId: WS, userId: USER, buffer }),
    ).rejects.toBeInstanceOf(StorageFullException);
    expect(quota.assertCanStore).toHaveBeenCalledWith(WS, buffer.length);
    expect(r2.uploadBuffer).not.toHaveBeenCalled();
    expect(cloudinary.uploadFromBuffer).not.toHaveBeenCalled();
    expect(mediaItems.createFromUpload).not.toHaveBeenCalled();
  });

  it('checks storage, stores, then saves the item, in that order', async () => {
    const { service, order } = make();
    await service.ingestBuffer({ workspaceId: WS, userId: USER, buffer });
    expect(order).toEqual(['quota', 'upload', 'create']);
  });

  it("names a file without a name 'Untitled'", async () => {
    const { service, mediaItems } = make();
    await service.ingestBuffer({ workspaceId: WS, userId: USER, buffer });
    expect(mediaItems.createFromUpload).toHaveBeenCalledWith(
      WS,
      USER,
      expect.anything(),
      expect.objectContaining({ name: 'Untitled' }),
    );
  });

  it('files the item into the folder with its tags', async () => {
    const { service, mediaItems, order } = make();
    await service.ingestBuffer({
      workspaceId: WS,
      userId: USER,
      buffer,
      categoryId: 'folder-1',
      tags: ['launch'],
    });
    expect(order[0]).toBe('folder');
    expect(mediaItems.assertMediaFolder).toHaveBeenCalledWith(WS, 'folder-1');
    expect(mediaItems.createFromUpload).toHaveBeenCalledWith(
      WS,
      USER,
      expect.anything(),
      expect.objectContaining({ categoryId: 'folder-1', tags: ['launch'] }),
    );
  });

  it('a bad folder fails before any bytes are stored', async () => {
    const { service, mediaItems, r2, quota } = make();
    mediaItems.assertMediaFolder.mockRejectedValue(
      new BadRequestException('Folder "Tpl" is not a media folder'),
    );
    await expect(
      service.ingestBuffer({
        workspaceId: WS,
        userId: USER,
        buffer,
        categoryId: 'tpl-folder',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(quota.assertCanStore).not.toHaveBeenCalled();
    expect(r2.uploadBuffer).not.toHaveBeenCalled();
  });

  it('base64 checks the decoded size and reads the mime type', async () => {
    const { service, quota, mediaItems } = make();
    await service.ingestBase64({
      workspaceId: WS,
      userId: USER,
      data: `data:image/png;base64,${pngBase64}`,
    });
    expect(quota.assertCanStore).toHaveBeenCalledWith(WS, buffer.length);
    expect(mediaItems.createFromUpload).toHaveBeenCalledWith(
      WS,
      USER,
      expect.anything(),
      expect.objectContaining({ name: 'Untitled', mimeType: 'image/png' }),
    );
  });

  // Cleanup of a failed save lives in createFromUpload, around the locked
  // insert only. Ingest never deletes: after a commit the bytes are a row's.
  describe('cleanup ownership (fix round 2)', () => {
    it.each([
      ['a generic failure', new Error('read failed after commit')],
      ['a 413', new StorageFullException({ used: 99, limit: 100 })],
      ['a conflict', new ConflictException({ code: 'UPLOAD_CONFLICT' })],
    ])(
      '%s from createFromUpload propagates; ingest deletes nothing',
      async (_n, err) => {
        const { service, mediaItems, cloudinary } = make();
        mediaItems.createFromUpload.mockRejectedValue(err);
        await expect(
          service.ingestBuffer({ workspaceId: WS, userId: USER, buffer }),
        ).rejects.toBe(err);
        expect(cloudinary.delete).not.toHaveBeenCalled();
      },
    );
  });

  describe('thumbnail cap (M5)', () => {
    it('a thumbnail over the cap is refused with 413 before any check or upload', async () => {
      const { service, r2, quota } = make();
      const big = Buffer.alloc(THUMBNAIL_MAX_BYTES + 1);
      await expect(
        service.ingestBuffer({
          workspaceId: WS,
          userId: USER,
          buffer: big,
          purpose: 'thumbnail',
        }),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);
      expect(quota.assertCanStore).not.toHaveBeenCalled();
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
    });

    it('a thumbnail at the cap is stored; the cap is 10 MB', async () => {
      expect(THUMBNAIL_MAX_BYTES).toBe(10 * 1024 * 1024);
      const { service, r2 } = make();
      await service.ingestBuffer({
        workspaceId: WS,
        userId: USER,
        buffer: sizedPng(THUMBNAIL_MAX_BYTES),
        purpose: 'thumbnail',
      });
      expect(r2.uploadBuffer).toHaveBeenCalledTimes(1);
    });

    it('the cap does not apply to a Library upload', async () => {
      const { service, r2 } = make();
      await service.ingestBuffer({
        workspaceId: WS,
        userId: USER,
        buffer: sizedPng(THUMBNAIL_MAX_BYTES + 1),
      });
      expect(r2.uploadBuffer).toHaveBeenCalledTimes(1);
    });
  });

  describe('documents are refused (they go through the R2 document presign)', () => {
    const pdfBytes = Buffer.from('%PDF-1.7 ...');
    const docxBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    const docBytes = Buffer.from([
      0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00,
    ]);

    it.each([
      ['a PDF mime type', { mimeType: 'application/pdf', buffer }],
      [
        'a DOCX mime type',
        {
          mimeType:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          buffer,
        },
      ],
      ['a .pptx name', { originalName: 'deck.PPTX', buffer }],
      ['a .doc name', { originalName: 'brief.doc', buffer }],
      [
        'PDF bytes under an image name',
        { originalName: 'a.png', buffer: pdfBytes },
      ],
      ['ZIP (DOCX/PPTX) bytes', { buffer: docxBytes }],
      ['OLE (DOC/PPT) bytes', { buffer: docBytes }],
      ['a raw resource type', { buffer, resourceType: 'raw' as const }],
    ])('upload/file refuses %s before uploading', async (_label, input) => {
      const { service, cloudinary, r2, quota, mediaItems } = make();
      await expect(
        service.ingestBuffer({ workspaceId: WS, userId: USER, ...input }),
      ).rejects.toBeInstanceOf(DocumentNeedsR2Exception);
      expect(cloudinary.uploadFromBuffer).not.toHaveBeenCalled();
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
      expect(quota.assertCanStore).not.toHaveBeenCalled();
      expect(mediaItems.createFromUpload).not.toHaveBeenCalled();
    });

    it('the 400 names the R2 route', async () => {
      const { service } = make();
      const err = await service
        .ingestBuffer({
          workspaceId: WS,
          userId: USER,
          buffer: pdfBytes,
          originalName: 'a.pdf',
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DocumentNeedsR2Exception);
      const ex = err as DocumentNeedsR2Exception;
      expect(ex.getStatus()).toBe(400);
      expect(ex.getResponse()).toMatchObject({
        code: 'DOCUMENT_NEEDS_R2',
        route: 'POST /media/r2/presign-composer-document',
      });
    });

    it('a thumbnail with PDF bytes is refused too', async () => {
      const { service, r2 } = make();
      await expect(
        service.ingestBuffer({
          workspaceId: WS,
          userId: USER,
          buffer: pdfBytes,
          purpose: 'thumbnail',
        }),
      ).rejects.toBeInstanceOf(DocumentNeedsR2Exception);
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
    });

    it('upload/url refuses a URL ending in a document extension, without downloading', async () => {
      const { service } = make();
      await expect(
        service.ingestRemoteUrl({
          workspaceId: WS,
          userId: USER,
          url: 'https://example.com/files/Report.pdf?dl=1',
        }),
      ).rejects.toBeInstanceOf(DocumentNeedsR2Exception);
      expect(mockedFetch).not.toHaveBeenCalled();
    });

    it('upload/base64 refuses a PDF data URI and bare PDF base64', async () => {
      const { service, r2 } = make();
      await expect(
        service.ingestBase64({
          workspaceId: WS,
          userId: USER,
          data: 'data:application/pdf;base64,AAAA',
        }),
      ).rejects.toBeInstanceOf(DocumentNeedsR2Exception);
      await expect(
        service.ingestBase64({
          workspaceId: WS,
          userId: USER,
          data: pdfBytes.toString('base64'),
        }),
      ).rejects.toBeInstanceOf(DocumentNeedsR2Exception);
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
    });
  });

  /**
   * The allowlist, at the doors it guards. `media-allowlist.spec.ts` tests
   * the RULES; these test that each ingest path applies them.
   */
  describe('only allowed media is stored', () => {
    /** A Linux binary, renamed and mislabelled as a picture. */
    const elf = Buffer.concat([
      Buffer.from([0x7f]),
      Buffer.from('ELF'),
      Buffer.alloc(28),
    ]);
    /** An SVG, which has no magic number at all. */
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );

    it('upload/file refuses an executable renamed as a picture', async () => {
      const { service, r2, quota } = make();
      await expect(
        service.ingestBuffer({
          workspaceId: WS,
          userId: USER,
          buffer: elf,
          originalName: 'cat.png',
          mimeType: 'image/png',
        }),
      ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
      expect(quota.assertCanStore).not.toHaveBeenCalled();
    });

    it('upload/file refuses an SVG, which no magic number can match', async () => {
      const { service, r2 } = make();
      await expect(
        service.ingestBuffer({
          workspaceId: WS,
          userId: USER,
          buffer: svg,
          originalName: 'logo.svg',
          mimeType: 'image/svg+xml',
        }),
      ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
    });

    it('upload/base64 refuses an executable data URI', async () => {
      const { service, r2 } = make();
      await expect(
        service.ingestBase64({
          workspaceId: WS,
          userId: USER,
          data: `data:image/png;base64,${elf.toString('base64')}`,
        }),
      ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
      expect(r2.uploadBuffer).not.toHaveBeenCalled();
    });
  });
});
