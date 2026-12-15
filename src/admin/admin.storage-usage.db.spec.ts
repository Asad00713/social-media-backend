import { AdminService } from './admin.service';
import {
  describeLibraryDb,
  withLibraryDb,
  ownR2File,
  ownR2Image,
  seedMediaItem,
  seedWorkspace,
} from '../media-library/testing/library-db';

/**
 * The admin Storage tab's provider split. An R2 row keeps its key in
 * `cloudinary_public_id` (the browser registers it there, and so does the
 * server for an R2 picture), so that column cannot say where a file lives:
 * `storage_provider` does.
 */
describeLibraryDb('AdminService.getStorageUsage provider split', () => {
  it('counts R2 pictures and videos as R2, legacy Cloudinary files as Cloudinary', async () => {
    await withLibraryDb(async (db, client) => {
      const { workspaceId, ownerId } = await seedWorkspace(client);
      const image = ownR2Image(workspaceId);
      const video = ownR2File(workspaceId);
      await seedMediaItem(client, {
        workspaceId,
        uploadedById: ownerId,
        fileUrl: image.fileUrl,
        cloudinaryPublicId: image.cloudinaryPublicId,
        storageProvider: 'r2',
        fileSize: 100,
      });
      await seedMediaItem(client, {
        workspaceId,
        uploadedById: ownerId,
        type: 'video',
        fileUrl: video.fileUrl,
        cloudinaryPublicId: video.cloudinaryPublicId,
        storageProvider: 'r2',
        fileSize: 1000,
      });
      await seedMediaItem(client, {
        workspaceId,
        uploadedById: ownerId,
        storageProvider: 'cloudinary',
        fileSize: 7,
      });

      const service = new AdminService(
        db,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      const usage = await service.getStorageUsage();
      const row = usage.byWorkspace.find((w) => w.workspaceId === workspaceId);
      expect(row?.bytes).toBe(1107);
      expect(row?.cloudinaryBytes).toBe(7);
    });
  });
});
