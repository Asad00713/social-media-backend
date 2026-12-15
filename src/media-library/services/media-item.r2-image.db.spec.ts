import { HttpException, Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import sharp from 'sharp';
import type { DbType } from '../../drizzle/db';
import type { CloudinaryService } from '../../media/cloudinary.service';
import type { CloudflareR2Service } from '../../media/cloudflare-r2.service';
import {
  describeLibraryDb,
  withLibraryDb,
  makeMediaItemService,
  makeStorageMocks,
  ownR2File,
  ownR2Image,
  ownR2Poster,
  seedWorkspace,
  TEST_R2_BASE,
} from '../testing/library-db';
import type { StoredUpload } from './media-item.service';
import { StorageObjectService } from './storage-object.service';

/** Real StorageObjectService over provider mocks, so its rules run for real. */
function setup(db: DbType) {
  const { cloudinary, r2 } = makeStorageMocks();
  const storageObjects = new StorageObjectService(
    cloudinary as unknown as CloudinaryService,
    r2 as unknown as CloudflareR2Service,
    db,
  );
  const service = makeMediaItemService(db, { storageObjects });
  return { cloudinary, r2, service };
}

async function row(client: PoolClient, id: string) {
  const r = await client.query<{
    type: string;
    width: number | null;
    height: number | null;
    mime_type: string | null;
    storage_provider: string;
    thumbnail_url: string | null;
    cloudinary_public_id: string | null;
  }>(
    `SELECT type, width, height, mime_type, storage_provider, thumbnail_url,
            cloudinary_public_id
       FROM media_items WHERE id = $1`,
    [id],
  );
  return r.rows[0];
}

async function rowCount(client: PoolClient, workspaceId: string) {
  const r = await client.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM media_items WHERE workspace_id = $1',
    [workspaceId],
  );
  return r.rows[0].n;
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describeLibraryDb(
  'POST items: an R2 picture is read from its stored bytes',
  () => {
    it('takes the width and height from the file, not from the client', async () => {
      await withLibraryDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        const { service, r2 } = setup(db);
        r2.getObjectRange.mockResolvedValue(
          await sharp({
            create: { width: 40, height: 30, channels: 3, background: '#123' },
          })
            .webp()
            .toBuffer(),
        );
        const file = ownR2Image(workspaceId, 'webp');
        const item = await service.create(workspaceId, ownerId, {
          type: 'image',
          name: 'photo',
          ...file,
          mimeType: 'image/png',
          width: 999,
          height: 999,
        });
        const saved = await row(client, item.id);
        expect(saved).toMatchObject({
          type: 'image',
          width: 40,
          height: 30,
          mime_type: 'image/webp',
          storage_provider: 'r2',
          cloudinary_public_id: file.cloudinaryPublicId,
        });
        // Only the head is read; the whole file never comes into memory.
        expect(r2.getObjectRange).toHaveBeenCalledWith(
          file.cloudinaryPublicId,
          0,
          expect.any(Number),
        );
        expect(r2.getObject).not.toHaveBeenCalled();
      });
    });

    it('a GIF is saved as a gif whatever the client said', async () => {
      await withLibraryDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        const { service, r2 } = setup(db);
        r2.getObjectRange.mockResolvedValue(
          await sharp({
            create: { width: 8, height: 6, channels: 3, background: '#000' },
          })
            .gif()
            .toBuffer(),
        );
        const item = await service.create(workspaceId, ownerId, {
          type: 'image',
          name: 'loop',
          ...ownR2Image(workspaceId, 'gif'),
        });
        expect((await row(client, item.id)).type).toBe('gif');
      });
    });

    it('bytes that are not a picture are refused (415), deleted, and nothing saved', async () => {
      await withLibraryDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        const { service, r2 } = setup(db);
        r2.getObjectRange.mockResolvedValue(
          Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
        );
        const file = ownR2Image(workspaceId, 'png');
        const err = await service
          .create(workspaceId, ownerId, { type: 'image', name: 'x', ...file })
          .catch((e: unknown) => e);
        expect((err as HttpException).getStatus()).toBe(415);
        expect(r2.deleteObject).toHaveBeenCalledWith(file.cloudinaryPublicId);
        expect(await rowCount(client, workspaceId)).toBe(0);
      });
    });

    it('a picture is its own thumbnail, as a picture stored through upload/file is', async () => {
      await withLibraryDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        const { service } = setup(db);
        const file = ownR2Image(workspaceId);
        const item = await service.create(workspaceId, ownerId, {
          type: 'image',
          name: 'photo',
          ...file,
        });
        expect((await row(client, item.id)).thumbnail_url).toBe(file.fileUrl);
      });
    });

    it('a stored picture over the 100 MB cap is refused (413) and deleted, so a retry does not loop', async () => {
      await withLibraryDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        const { service, r2 } = setup(db);
        r2.verifyObject.mockResolvedValue({
          exists: true,
          contentLength: 100 * 1024 * 1024 + 1,
        });
        const file = ownR2Image(workspaceId);
        const err = await service
          .create(workspaceId, ownerId, { type: 'image', name: 'x', ...file })
          .catch((e: unknown) => e);
        expect((err as HttpException).getStatus()).toBe(413);
        expect(r2.deleteObject).toHaveBeenCalledWith(file.cloudinaryPublicId);
        expect(r2.getObjectRange).not.toHaveBeenCalled();
        expect(await rowCount(client, workspaceId)).toBe(0);
      });
    });

    it('a picture key registered as a video is refused (400)', async () => {
      await withLibraryDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        const { service } = setup(db);
        const err = await service
          .create(workspaceId, ownerId, {
            type: 'video',
            name: 'x',
            ...ownR2Image(workspaceId),
          })
          .catch((e: unknown) => e);
        expect((err as HttpException).getStatus()).toBe(400);
        expect(await rowCount(client, workspaceId)).toBe(0);
      });
    });

    it('a picture whose bytes are not there yet is 400 UPLOAD_NOT_FINISHED', async () => {
      await withLibraryDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        const { service, r2 } = setup(db);
        r2.verifyObject.mockResolvedValue({ exists: false });
        const err = await service
          .create(workspaceId, ownerId, {
            type: 'image',
            name: 'x',
            ...ownR2Image(workspaceId),
          })
          .catch((e: unknown) => e);
        expect((err as HttpException).getStatus()).toBe(400);
        expect((err as HttpException).getResponse()).toMatchObject({
          code: 'UPLOAD_NOT_FINISHED',
        });
      });
    });

    it('an R2 video is not read: its bytes never leave the bucket', async () => {
      await withLibraryDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        const { service, r2 } = setup(db);
        await service.create(workspaceId, ownerId, {
          type: 'video',
          name: 'clip',
          ...ownR2File(workspaceId),
          width: 1080,
          height: 1920,
        });
        expect(r2.getObject).not.toHaveBeenCalled();
      });
    });

    it('a video keeps an R2 poster as its thumbnail', async () => {
      await withLibraryDb(async (db, client) => {
        const { workspaceId, ownerId } = await seedWorkspace(client);
        const { service } = setup(db);
        const poster = ownR2Poster(workspaceId);
        const item = await service.create(workspaceId, ownerId, {
          type: 'video',
          name: 'clip',
          ...ownR2File(workspaceId),
          thumbnailUrl: poster.url,
        });
        expect((await row(client, item.id)).thumbnail_url).toBe(poster.url);
      });
    });
  },
);

describeLibraryDb('createFromUpload: an R2 picture the server stored', () => {
  function r2Upload(workspaceId: string): StoredUpload {
    const key = `composer/images/${workspaceId}/system/1700000000000-${'e'.repeat(24)}.png`;
    return {
      storageProvider: 'r2',
      publicId: key,
      url: `${TEST_R2_BASE}/${key}`,
      secureUrl: `${TEST_R2_BASE}/${key}`,
      format: 'png',
      resourceType: 'image',
      bytes: 10,
      width: 4,
      height: 3,
    };
  }

  it('is saved as an R2 row whose thumbnail is the picture itself', async () => {
    await withLibraryDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const { service } = setup(db);
      const upload = r2Upload(workspaceId);
      const item = await service.createFromUpload(
        workspaceId,
        ownerId,
        upload,
        {
          name: 'p',
          mimeType: 'image/png',
        },
      );
      expect(await row(client, item.id)).toMatchObject({
        storage_provider: 'r2',
        cloudinary_public_id: upload.publicId,
        thumbnail_url: upload.secureUrl,
        width: 4,
        height: 3,
      });
    });
  });

  it('a save that fails deletes the orphan from R2, never Cloudinary', async () => {
    await withLibraryDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const { service, r2, cloudinary } = setup(db);
      const upload = r2Upload(workspaceId);
      const err = await service
        .createFromUpload(workspaceId, ownerId, upload, {
          name: 'p',
          // A folder of another workspace fails the insert.
          categoryId: '00000000-0000-0000-0000-000000000001',
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(r2.deleteObject).toHaveBeenCalledWith(upload.publicId);
      expect(cloudinary.delete).not.toHaveBeenCalled();
    });
  });
});
