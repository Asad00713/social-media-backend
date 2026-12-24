import { z } from 'zod';
import type { AgentToolDefinition } from '../maestro.types';
import type { MediaSourcesService } from '../../media-sources/media-sources.service';
import type { ChannelService } from '../../channels/services/channel.service';
import type { CloudStoragePlatform } from '../../media-sources/media-sources.types';
import { REFERENCE_USAGE_HINT, withReferences } from './references';

/**
 * Import from a cloud storage account the workspace already connected
 * (Dropbox, Google Photos, OneDrive), through the same MediaSourcesService the
 * Library's "Import from" dialog calls (media-sources.controller,
 * `posts:draft`). Maestro never connects an account; connect_channel offers
 * the button for that.
 *
 * Google Drive is the exception: it runs on the `drive.file` scope, so only
 * files the user picked in Google's own Picker are reachable and there is no
 * server listing — the tool says so instead of failing.
 */

export interface CloudImportDeps {
  sources: Pick<MediaSourcesService, 'browse' | 'import'>;
  channels: Pick<ChannelService, 'getWorkspaceChannels'>;
}

const CLOUD: ReadonlySet<string> = new Set<CloudStoragePlatform>([
  'dropbox',
  'google_drive',
  'onedrive',
  'google_photos',
]);

const DRIVE_PICKER_NOTE =
  'Google Drive files can only be picked in the Library: Import from > Google Drive opens Google’s own picker. Maestro cannot list Drive.';

export function createCloudImportTools(
  deps: CloudImportDeps,
): AgentToolDefinition[] {
  async function cloudChannel(workspaceId: string, channelId: number) {
    const all = await deps.channels.getWorkspaceChannels(workspaceId);
    return all.find((c) => c.id === channelId && CLOUD.has(c.platform));
  }

  return [
    {
      name: 'cloud_import',
      description:
        "Bring pictures or videos into the workspace Library from the user's " +
        'connected cloud storage (Dropbox, Google Photos, OneDrive). sources lists ' +
        'the connected accounts, browse lists files in one, import copies one file ' +
        'into the Library. If nothing is connected, offer connect_channel. ' +
        'Google Drive cannot be browsed here.\n\n' +
        REFERENCE_USAGE_HINT,
      inputSchema: {
        action: z.enum(['sources', 'browse', 'import']),
        channelId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('The cloud account id from sources.'),
        browse: z
          .enum(['media', 'images', 'videos', 'folders', 'search'])
          .optional()
          .describe('What to list. Defaults to media.'),
        path: z.string().max(1000).optional().describe('A folder path or id.'),
        query: z.string().max(200).optional().describe('For browse: search.'),
        cursor: z.string().max(2000).optional(),
        limit: z.number().int().min(1).max(50).optional(),
        fileId: z
          .string()
          .min(1)
          .max(1000)
          .optional()
          .describe('For import: the file id from browse.'),
        kind: z.enum(['image', 'video']).optional().describe('For import.'),
      },
      policy: (args) =>
        args.action === 'import'
          ? { access: 'posts:draft', risk: 'R1' }
          : args.action === 'browse'
            ? // REST browse is posts:draft; file names may be other people's.
              { access: 'posts:draft', risk: 'R0', taints: true }
            : { access: 'read', risk: 'R0' },
      handler: async (args, ctx) => {
        const action = args.action as 'sources' | 'browse' | 'import';

        if (action === 'sources') {
          const all = await deps.channels.getWorkspaceChannels(ctx.workspaceId);
          const sources = all
            .filter((c) => CLOUD.has(c.platform))
            .map((c) => ({
              channelId: c.id,
              platform: c.platform,
              name: c.displayName,
              status: c.connectionStatus,
              browsable: c.platform !== 'google_drive',
            }));
          return {
            sources,
            emptyReason:
              sources.length === 0
                ? 'No cloud storage is connected. Offer connect_channel for Dropbox or Google Drive.'
                : null,
          };
        }

        const channelId =
          typeof args.channelId === 'number' ? args.channelId : 0;
        const channel = channelId
          ? await cloudChannel(ctx.workspaceId, channelId)
          : undefined;
        if (!channel) {
          return {
            done: false,
            message:
              'That is not a connected cloud storage account in this workspace. Call cloud_import with action sources.',
          };
        }
        if (channel.platform === 'google_drive') {
          return { done: false, message: DRIVE_PICKER_NOTE };
        }

        if (action === 'browse') {
          const res = await deps.sources.browse(ctx.workspaceId, channelId, {
            kind: (args.browse as 'media') ?? 'media',
            path: typeof args.path === 'string' ? args.path : undefined,
            query: typeof args.query === 'string' ? args.query : undefined,
            cursor: typeof args.cursor === 'string' ? args.cursor : undefined,
            limit: typeof args.limit === 'number' ? args.limit : 20,
          });
          return {
            platform: channel.platform,
            items: res.items.map((i) => ({
              fileId: i.id,
              kind: i.kind,
              name: i.name,
              sizeBytes: i.sizeBytes ?? null,
            })),
            folders: res.folders,
            nextCursor: res.nextCursor ?? null,
          };
        }

        const fileId = typeof args.fileId === 'string' ? args.fileId : '';
        const kind = args.kind === 'video' ? 'video' : 'image';
        if (!fileId) {
          return { done: false, message: 'Which file? Pass its fileId.' };
        }
        const res = await deps.sources.import(
          ctx.workspaceId,
          channelId,
          { fileId, kind },
          ctx.userId,
        );
        const item = res.libraryItem;
        return withReferences(
          {
            imported: Boolean(item),
            id: item?.id ?? null,
            name: item?.name ?? null,
            type: res.type,
            sizeBytes: res.sizeBytes,
          },
          item
            ? [
                {
                  kind: 'media',
                  id: item.id,
                  label: item.name,
                  status: res.type,
                },
              ]
            : [],
        );
      },
    },
  ];
}
