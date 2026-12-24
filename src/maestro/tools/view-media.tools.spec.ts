import { NotFoundException } from '@nestjs/common';
import {
  MAX_VIEW_IMAGES,
  createViewMediaTools,
  type ViewMediaToolDeps,
} from './view-media.tools';
import { ToolResultWithImages, runTool, type ToolImage } from './run-tool';
import { policyFor } from './tool-policy';
import { gateTools } from './capability-gate';
import type { ToolContext } from '../maestro.types';

const MINE = 'ws-mine';
const THEIRS = 'ws-theirs';
const ctx: ToolContext = { userId: 'u1', workspaceId: MINE };

interface Item {
  id: string;
  workspaceId: string;
  name: string;
  type: string;
  fileUrl: string;
  thumbnailUrl?: string | null;
  isDeleted?: boolean;
}
interface Post {
  id: string;
  workspaceId: string;
  mediaItems: { url: string; type: string; thumbnailUrl?: string }[];
  targets: { platform: string; contentOverride?: unknown }[];
  platformContent?: unknown;
}

const ITEMS: Item[] = [
  {
    id: 'img-1',
    workspaceId: MINE,
    name: 'Logo',
    type: 'image',
    fileUrl: 'https://cdn.x/logo.png',
  },
  {
    id: 'img-2',
    workspaceId: MINE,
    name: 'Banner',
    type: 'image',
    fileUrl: 'https://cdn.x/banner.jpg',
  },
  {
    id: 'vid-1',
    workspaceId: MINE,
    name: 'Clip',
    type: 'video',
    fileUrl: 'https://cdn.x/clip.mp4',
    thumbnailUrl: 'https://cdn.x/clip.jpg',
  },
  {
    id: 'vid-2',
    workspaceId: MINE,
    name: 'Raw',
    type: 'video',
    fileUrl: 'https://cdn.x/raw.mp4',
    thumbnailUrl: null,
  },
  {
    id: 'doc-1',
    workspaceId: MINE,
    name: 'Deck',
    type: 'document',
    fileUrl: 'https://cdn.x/deck.pdf',
  },
  {
    id: 'binned',
    workspaceId: MINE,
    name: 'Old',
    type: 'image',
    fileUrl: 'https://cdn.x/old.png',
    isDeleted: true,
  },
  {
    id: 'foreign',
    workspaceId: THEIRS,
    name: 'Secret',
    type: 'image',
    fileUrl: 'https://cdn.x/secret.png',
  },
];

const POSTS: Post[] = [
  {
    id: 'p-mixed',
    workspaceId: MINE,
    mediaItems: [{ url: 'https://cdn.x/p1.jpg', type: 'image' }],
    targets: [{ platform: 'threads' }, { platform: 'instagram' }],
  },
  {
    id: 'p-threads',
    workspaceId: MINE,
    mediaItems: [{ url: 'https://cdn.x/t.jpg', type: 'image' }],
    targets: [{ platform: 'threads' }],
  },
  {
    id: 'p-unknown',
    workspaceId: MINE,
    mediaItems: [{ url: 'https://cdn.x/u.jpg', type: 'image' }],
    targets: [{ platform: 'nonsense' }],
  },
  {
    id: 'p-per-channel',
    workspaceId: MINE,
    mediaItems: [],
    targets: [
      {
        platform: 'threads',
        contentOverride: {
          mediaItems: [
            { url: 'https://cdn.x/threads-only.jpg', type: 'image' },
          ],
        },
      },
      {
        platform: 'linkedin',
        contentOverride: {
          mediaItems: [{ url: 'https://cdn.x/li.jpg', type: 'image' }],
        },
      },
    ],
  },
  {
    id: 'p-foreign',
    workspaceId: THEIRS,
    mediaItems: [{ url: 'https://cdn.x/foreign.jpg', type: 'image' }],
    targets: [{ platform: 'instagram' }],
  },
];

/** Fakes that scope like the real services: (workspaceId, id) or NotFound. */
function deps() {
  const findOne = jest.fn((ws: string, id: string) => {
    const row = ITEMS.find((i) => i.id === id && i.workspaceId === ws);
    if (!row) {
      return Promise.reject(new NotFoundException('Media item not found'));
    }
    return Promise.resolve(row);
  });
  const getPost = jest.fn((id: string, ws: string) => {
    const row = POSTS.find((p) => p.id === id && p.workspaceId === ws);
    if (!row) return Promise.reject(new NotFoundException('Post not found'));
    return Promise.resolve(row);
  });
  const loadImage = jest.fn(
    (url: string): Promise<ToolImage | null> =>
      Promise.resolve({
        mediaType: 'image/jpeg',
        data: Buffer.from(`bytes of ${url}`).toString('base64'),
      }),
  );
  const d: ViewMediaToolDeps = {
    items: { findOne },
    posts: { getPost },
    loadImage,
  };
  return Object.assign(d, { findOne, getPost, loadImage });
}

/** The URLs the tool loaded, in order. */
function loaded(d: ReturnType<typeof deps>): string[] {
  return d.loadImage.mock.calls.map(([url]) => url);
}

async function call(d: ViewMediaToolDeps, args: Record<string, unknown>) {
  const [tool] = createViewMediaTools(d);
  return tool.handler(args, ctx);
}

/** The JSON part and the pictures of a result. */
function parts(out: unknown): {
  data: Record<string, unknown>;
  images: readonly ToolImage[];
} {
  if (out instanceof ToolResultWithImages) {
    return { data: out.data as Record<string, unknown>, images: out.images };
  }
  return { data: out as Record<string, unknown>, images: [] };
}

describe('view_media', () => {
  it('is a read: R0, any member', () => {
    const [tool] = createViewMediaTools(deps());
    expect(tool.name).toBe('view_media');
    expect(policyFor(tool.policy!, {})).toEqual({ access: 'read', risk: 'R0' });
  });

  it("shows this workspace's library images to the model", async () => {
    const d = deps();
    const { data, images } = parts(
      await call(d, { libraryItemIds: ['img-1', 'img-2'] }),
    );
    expect(data).toMatchObject({ kind: 'media_view', ok: true });
    expect(images).toHaveLength(2);
    expect(d.findOne).toHaveBeenCalledWith(MINE, 'img-1');
    expect(loaded(d)).toEqual([
      'https://cdn.x/logo.png',
      'https://cdn.x/banner.jpg',
    ]);
  });

  describe('workspace scoping', () => {
    it("another workspace's library item is not found, and never fetched", async () => {
      const d = deps();
      const out = parts(await call(d, { libraryItemIds: ['foreign'] }));
      expect(out.data).toMatchObject({ ok: false });
      expect(JSON.stringify(out.data)).toMatch(/not found in this workspace/);
      expect(JSON.stringify(out.data)).not.toContain('secret.png');
      expect(d.loadImage).not.toHaveBeenCalled();
      // Looked up under the CALLER's workspace only.
      expect(d.findOne).toHaveBeenCalledWith(MINE, 'foreign');
      expect(d.findOne).not.toHaveBeenCalledWith(THEIRS, expect.anything());
    });

    it("another workspace's post is refused, and its media never fetched", async () => {
      const d = deps();
      const out = await call(d, { postId: 'p-foreign' });
      expect(out).toEqual({
        kind: 'media_view',
        ok: false,
        message: 'Post not found in this workspace.',
      });
      expect(d.getPost).toHaveBeenCalledWith('p-foreign', MINE);
      expect(d.loadImage).not.toHaveBeenCalled();
    });

    it('a foreign id next to a real one: only the real one is shown', async () => {
      const d = deps();
      const { data, images } = parts(
        await call(d, { libraryItemIds: ['foreign', 'img-1'] }),
      );
      expect(images).toHaveLength(1);
      expect(data.images).toEqual([
        expect.objectContaining({
          libraryItemId: 'img-1',
          url: 'https://cdn.x/logo.png',
        }),
      ]);
    });
  });

  describe('Threads never reaches the model', () => {
    it('a post whose only channel is Threads is refused, nothing fetched', async () => {
      const d = deps();
      const out = parts(await call(d, { postId: 'p-threads' }));
      expect(out.data).toMatchObject({ kind: 'media_view', ok: false });
      expect(String(out.data.message)).toMatch(/Threads/);
      expect(out.images).toHaveLength(0);
      expect(d.loadImage).not.toHaveBeenCalled();
    });

    it('an unknown platform counts as Threads (fail closed)', async () => {
      const d = deps();
      const out = parts(await call(d, { postId: 'p-unknown' }));
      expect(out.data).toMatchObject({ ok: false });
      expect(d.loadImage).not.toHaveBeenCalled();
    });

    it('a post going to Threads AND another channel shows the shared media', async () => {
      const d = deps();
      const { images } = parts(await call(d, { postId: 'p-mixed' }));
      expect(images).toHaveLength(1);
      expect(d.loadImage).toHaveBeenCalledWith('https://cdn.x/p1.jpg');
    });

    it("per-channel media: the Threads channel's own list is skipped", async () => {
      const d = deps();
      await call(d, { postId: 'p-per-channel' });
      const urls = loaded(d);
      expect(urls).toEqual(['https://cdn.x/li.jpg']);
      expect(urls).not.toContain('https://cdn.x/threads-only.jpg');
    });
  });

  it('a video shows its thumbnail, or a note when it has none; a document is not an image', async () => {
    const d = deps();
    const { data } = parts(
      await call(d, { libraryItemIds: ['vid-1', 'vid-2', 'doc-1', 'binned'] }),
    );
    expect(loaded(d)).toEqual(['https://cdn.x/clip.jpg']);
    expect(data.images).toEqual([
      expect.objectContaining({
        kind: 'video_thumbnail',
        libraryItemId: 'vid-1',
      }),
    ]);
    const notes = (data.notes as string[]).join(' ');
    expect(notes).toMatch(/Raw has no thumbnail/);
    expect(notes).toMatch(/Deck is not an image/);
    expect(notes).toMatch(/in the bin/);
  });

  it(`refuses more than ${MAX_VIEW_IMAGES} library ids, and caps library + post at ${MAX_VIEW_IMAGES}`, async () => {
    const d = deps();
    const five = ['img-1', 'img-2', 'vid-1', 'a', 'b'];
    expect(await call(d, { libraryItemIds: five })).toMatchObject({
      ok: false,
    });
    expect(d.loadImage).not.toHaveBeenCalled();

    const { images, data } = parts(
      await call(d, {
        libraryItemIds: ['img-1', 'img-2', 'vid-1', 'img-1'],
        postId: 'p-mixed',
      }),
    );
    // img-1 twice counts once: img-1, img-2, vid-1 thumb, the post's picture.
    expect(images).toHaveLength(MAX_VIEW_IMAGES);
    expect(d.loadImage).toHaveBeenCalledTimes(MAX_VIEW_IMAGES);
    expect(data.notes).toEqual([]);
  });

  it('a picture that cannot be loaded becomes a note, not an image', async () => {
    const d = deps();
    d.loadImage.mockResolvedValueOnce(null);
    const { images, data } = parts(
      await call(d, { libraryItemIds: ['img-1', 'img-2'] }),
    );
    expect(images).toHaveLength(1);
    expect((data.notes as string[])[0]).toMatch(/Logo could not be read/);
  });

  it('asks for something to look at', async () => {
    expect(await call(deps(), {})).toMatchObject({ ok: false });
  });

  describe('through runTool (both runtimes)', () => {
    it('the pictures ride beside the JSON, never inside it', async () => {
      const [tool] = createViewMediaTools(deps());
      const outcome = await runTool(tool, { libraryItemIds: ['img-1'] }, ctx);
      expect(outcome.isError).toBe(false);
      expect(outcome.images).toHaveLength(1);
      const b64 = outcome.images![0].data;
      expect(outcome.text).not.toContain(b64);
      expect(JSON.parse(outcome.text)).toMatchObject({
        kind: 'media_view',
        ok: true,
        images: [{ index: 0, source: 'library', libraryItemId: 'img-1' }],
      });
    });

    it('the policy gate passes the pictures through untouched', async () => {
      const gated = gateTools(createViewMediaTools(deps()), {
        access: { assertCan: jest.fn() },
        confirmBeforeSend: true,
      });
      const outcome = await runTool(
        gated[0],
        { libraryItemIds: ['img-1'] },
        ctx,
      );
      expect(outcome.images).toHaveLength(1);
    });

    it('an ordinary tool has no images', async () => {
      const outcome = await runTool(
        {
          name: 'x',
          description: 'x',
          inputSchema: {},
          handler: () => Promise.resolve({ ok: true }),
        },
        {},
        ctx,
      );
      expect(outcome.images).toBeUndefined();
    });
  });
});
