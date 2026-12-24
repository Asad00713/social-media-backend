import type { ToolContext } from '../maestro.types';
import { policyFor } from './tool-policy';
import {
  createCloudImportTools,
  type CloudImportDeps,
} from './cloud-import.tools';

const CTX: ToolContext = { userId: 'u1', workspaceId: 'ws-1' };

function fakeDeps() {
  return {
    channels: {
      getWorkspaceChannels: jest.fn(() =>
        Promise.resolve([
          {
            id: 1,
            platform: 'dropbox',
            displayName: 'My Dropbox',
            connectionStatus: 'connected',
          },
          {
            id: 2,
            platform: 'google_drive',
            displayName: 'Drive',
            connectionStatus: 'connected',
          },
          {
            id: 3,
            platform: 'instagram',
            displayName: 'IG',
            connectionStatus: 'connected',
          },
        ]),
      ),
    },
    sources: {
      browse: jest.fn(() =>
        Promise.resolve({
          items: [
            {
              id: '/a.jpg',
              kind: 'image',
              name: 'a.jpg',
              thumbnailUrl: 't',
              sizeBytes: 10,
            },
          ],
          folders: [],
        }),
      ),
      import: jest.fn(() =>
        Promise.resolve({
          url: 'https://cdn/x.jpg',
          type: 'image',
          sizeBytes: 10,
          libraryItem: { id: 'm1', name: 'a' },
        }),
      ),
    },
  };
}

function tool(d: ReturnType<typeof fakeDeps>) {
  return createCloudImportTools(d as unknown as CloudImportDeps)[0];
}

describe('cloud_import', () => {
  it('policy: sources read, browse R0 posts:draft tainting, import R1 posts:draft', () => {
    const t = tool(fakeDeps());
    expect(policyFor(t.policy!, { action: 'sources' })).toEqual({
      access: 'read',
      risk: 'R0',
    });
    expect(policyFor(t.policy!, { action: 'browse' })).toEqual({
      access: 'posts:draft',
      risk: 'R0',
      taints: true,
    });
    expect(policyFor(t.policy!, { action: 'import' })).toEqual({
      access: 'posts:draft',
      risk: 'R1',
    });
  });

  it('sources lists only cloud storage accounts of ctx.workspaceId', async () => {
    const d = fakeDeps();
    const res = (await tool(d).handler({ action: 'sources' }, CTX)) as {
      sources: { channelId: number }[];
    };
    expect(d.channels.getWorkspaceChannels).toHaveBeenCalledWith('ws-1');
    expect(res.sources.map((s) => s.channelId)).toEqual([1, 2]);
  });

  it('refuses a channel that is not cloud storage in this workspace', async () => {
    const d = fakeDeps();
    const res = (await tool(d).handler(
      { action: 'import', channelId: 3, fileId: 'x', kind: 'image' },
      CTX,
    )) as { done: boolean };
    expect(res.done).toBe(false);
    expect(d.sources.import).not.toHaveBeenCalled();
  });

  it('explains Google Drive needs the picker instead of calling the service', async () => {
    const d = fakeDeps();
    const res = (await tool(d).handler(
      { action: 'browse', channelId: 2 },
      CTX,
    )) as {
      message: string;
    };
    expect(res.message).toContain('picker');
    expect(d.sources.browse).not.toHaveBeenCalled();
  });

  it('browses and imports through MediaSourcesService with ctx ids', async () => {
    const d = fakeDeps();
    await tool(d).handler(
      { action: 'browse', channelId: 1, browse: 'images' },
      CTX,
    );
    expect(d.sources.browse).toHaveBeenCalledWith(
      'ws-1',
      1,
      expect.objectContaining({ kind: 'images', limit: 20 }),
    );
    await tool(d).handler(
      {
        action: 'import',
        channelId: 1,
        fileId: '/a.jpg',
        kind: 'image',
        workspaceId: 'evil',
      },
      CTX,
    );
    expect(d.sources.import).toHaveBeenCalledWith(
      'ws-1',
      1,
      { fileId: '/a.jpg', kind: 'image' },
      'u1',
    );
  });
});
