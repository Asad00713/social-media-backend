import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { policyFor, type ToolPolicy } from './tool-policy';
import {
  createLibraryManageTools,
  type LibraryManageDeps,
} from './library-manage.tools';
import type { ConfirmText } from './tool-policy';

/** These tools build their card text synchronously; read it as such. */
function syncConfirm(p: ToolPolicy) {
  return (args: Record<string, unknown>, ctx: ToolContext): ConfirmText =>
    p.confirm!(args, ctx) as ConfirmText;
}

const CTX: ToolContext = { userId: 'u1', workspaceId: 'ws-1' };
const ID = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';

function fakeDeps(over: Partial<Record<string, unknown>> = {}) {
  const row = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: `item ${id.slice(0, 4)}`,
    type: 'image',
    tags: ['Brand', 'old'],
    ...extra,
  });
  const store = () => ({
    findOne: jest.fn((_ws: string, id: string) => Promise.resolve(row(id))),
    update: jest.fn((_ws: string, id: string, dto: Record<string, unknown>) =>
      Promise.resolve(row(id, dto)),
    ),
    softDelete: jest.fn((_ws: string, id: string) => Promise.resolve(row(id))),
  });
  const deps = {
    ingest: {
      ingestRemoteUrl: jest.fn(() =>
        Promise.resolve({
          upload: { bytes: 1234 },
          libraryItem: row(ID),
        }),
      ),
    },
    trackStockDownload: jest.fn(() => Promise.resolve()),
    items: store(),
    templates: store(),
    snippets: store(),
    links: store(),
    usage: {
      getUsage: jest.fn(() => Promise.resolve({ items: [], total: 0 })),
    },
    categories: {
      create: jest.fn((_ws: string, _u: string, dto: { name: string }) =>
        Promise.resolve({ id: 'f1', name: dto.name }),
      ),
      update: jest.fn((_ws: string, id: string, dto: { name: string }) =>
        Promise.resolve({ id, name: dto.name }),
      ),
      delete: jest.fn(() => Promise.resolve({ success: true })),
    },
    bin: {
      list: jest.fn(() =>
        Promise.resolve({
          items: [
            {
              kind: 'media',
              id: ID,
              name: 'old logo',
              type: 'image',
              deletedAt: '2026-12-01',
              deletedBy: { id: 'u1', name: 'Sam', avatarUrl: null },
              purgeAt: '2026-12-31',
            },
          ],
          total: 1,
          countsByKind: { media: 1, template: 0, snippet: 0, link: 0 },
        }),
      ),
      restore: jest.fn(() => Promise.resolve({ restored: 1 })),
      deleteForever: jest.fn(() => Promise.resolve({ deleted: 1 })),
      empty: jest.fn(() => Promise.resolve({ deleted: 7 })),
    },
    ...over,
  };
  return deps;
}

function tool(deps: ReturnType<typeof fakeDeps>, name: string) {
  const t = createLibraryManageTools(deps as unknown as LibraryManageDeps).find(
    (x) => x.name === name,
  );
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

function policy(t: AgentToolDefinition, args: Record<string, unknown> = {}) {
  if (!t.policy) throw new Error('no policy');
  return policyFor(t.policy, args);
}

describe('library manage tools', () => {
  it('every tool declares an inline policy', () => {
    const tools = createLibraryManageTools(
      fakeDeps() as unknown as LibraryManageDeps,
    );
    expect(tools.map((t) => t.name).sort()).toEqual([
      'library_bin',
      'library_delete',
      'library_folder',
      'library_import',
      'library_update',
    ]);
    for (const t of tools) expect(t.policy).toBeDefined();
  });

  describe('library_import', () => {
    it('is an R1 posts:draft write, like POST media/upload/url', () => {
      const p = policy(tool(fakeDeps(), 'library_import'));
      expect(p).toEqual({ access: 'posts:draft', risk: 'R1' });
    });

    it('ingests into ctx.workspaceId as ctx.userId, never a model id', async () => {
      const d = fakeDeps();
      await tool(d, 'library_import').handler(
        {
          source: 'url',
          url: 'https://example.com/a.png',
          workspaceId: 'ws-evil',
          folderId: ID2,
          tags: ['x'],
        },
        CTX,
      );
      expect(d.ingest.ingestRemoteUrl).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: 'ws-1',
          userId: 'u1',
          url: 'https://example.com/a.png',
          categoryId: ID2,
          tags: ['x'],
        }),
      );
    });

    it('refuses a non-https link before downloading anything', async () => {
      const d = fakeDeps();
      const res = (await tool(d, 'library_import').handler(
        { source: 'url', url: 'http://example.com/a.png' },
        CTX,
      )) as { imported: boolean };
      expect(res.imported).toBe(false);
      expect(d.ingest.ingestRemoteUrl).not.toHaveBeenCalled();
    });

    it('pings Unsplash only for a stock pick', async () => {
      const d = fakeDeps();
      await tool(d, 'library_import').handler(
        {
          source: 'stock',
          url: 'https://images.unsplash.com/p.jpg',
          downloadLocation: 'https://api.unsplash.com/photos/x/download',
        },
        CTX,
      );
      expect(d.trackStockDownload).toHaveBeenCalledWith(
        'https://api.unsplash.com/photos/x/download',
      );

      const d2 = fakeDeps();
      await tool(d2, 'library_import').handler(
        {
          source: 'url',
          url: 'https://example.com/a.png',
          downloadLocation: 'https://api.unsplash.com/photos/x/download',
        },
        CTX,
      );
      expect(d2.trackStockDownload).not.toHaveBeenCalled();
    });

    it('a failing tracking ping does not fail the import', async () => {
      const d = fakeDeps({
        trackStockDownload: jest.fn(() => Promise.reject(new Error('down'))),
      });
      const res = (await tool(d, 'library_import').handler(
        {
          source: 'stock',
          url: 'https://images.unsplash.com/p.jpg',
          downloadLocation: 'https://api.unsplash.com/photos/x/download',
        },
        CTX,
      )) as { kind: string; data: { imported: boolean } };
      // A success rides in a reference payload (the item's chip).
      expect(res.kind).toBe('refs');
      expect(res.data.imported).toBe(true);
      expect(d.trackStockDownload).toHaveBeenCalled();
    });

    it('applies a given name and alt text to the new item', async () => {
      const d = fakeDeps();
      await tool(d, 'library_import').handler(
        {
          source: 'attachment',
          url: 'https://r2.example.com/a.png',
          name: 'Hero',
          altText: 'A red mug',
        },
        CTX,
      );
      expect(d.items.update).toHaveBeenCalledWith('ws-1', ID, {
        name: 'Hero',
        altText: 'A red mug',
      });
    });
  });

  describe('library_update', () => {
    it('is an R1 posts:draft write, like PUT items/:id', () => {
      expect(policy(tool(fakeDeps(), 'library_update'))).toEqual({
        access: 'posts:draft',
        risk: 'R1',
      });
    });

    it('merges added and removed tags over the current ones', async () => {
      const d = fakeDeps();
      await tool(d, 'library_update').handler(
        {
          kind: 'media',
          id: ID,
          addTags: ['launch', 'brand'],
          removeTags: ['OLD'],
        },
        CTX,
      );
      expect(d.items.findOne).toHaveBeenCalledWith('ws-1', ID);
      // 'Brand' kept once (case-insensitive), 'old' removed, 'launch' added.
      const dto = d.items.update.mock.calls[0][2];
      expect(dto.tags).toEqual(['brand', 'launch']);
    });

    it('routes by kind and sends only the fields given', async () => {
      const d = fakeDeps();
      await tool(d, 'library_update').handler(
        { kind: 'template', id: ID, name: 'Launch', starred: true },
        CTX,
      );
      expect(d.templates.update).toHaveBeenCalledWith('ws-1', ID, {
        name: 'Launch',
        isStarred: true,
      });
      expect(d.items.update).not.toHaveBeenCalled();
    });

    it('null folderId unfiles a media item', async () => {
      const d = fakeDeps();
      await tool(d, 'library_update').handler(
        { kind: 'media', id: ID, folderId: null },
        CTX,
      );
      expect(d.items.update).toHaveBeenCalledWith('ws-1', ID, {
        categoryId: null,
      });
    });

    it('refuses alt text on a non-media item without writing', async () => {
      const d = fakeDeps();
      const res = (await tool(d, 'library_update').handler(
        { kind: 'snippet', id: ID, altText: 'x' },
        CTX,
      )) as { updated: boolean };
      expect(res.updated).toBe(false);
      expect(d.snippets.update).not.toHaveBeenCalled();
    });

    it('writes nothing when nothing would change', async () => {
      const d = fakeDeps();
      const res = (await tool(d, 'library_update').handler(
        { kind: 'media', id: ID },
        CTX,
      )) as { updated: boolean };
      expect(res.updated).toBe(false);
      expect(d.items.update).not.toHaveBeenCalled();
    });
  });

  describe('library_delete', () => {
    it('is R2, always confirms, and needs posts:draft like DELETE items/:id', () => {
      const p = policy(tool(fakeDeps(), 'library_delete'), {
        kind: 'media',
        ids: [ID],
      });
      expect(p.access).toBe('posts:draft');
      expect(p.risk).toBe('R2');
      expect(p.alwaysConfirm).toBe(true);
      const card = syncConfirm(p)({ kind: 'media', ids: [ID, ID2] }, CTX);
      expect(card.summary).toContain('2 media items');
      expect(card.summary).not.toContain('scheduled');
    });

    it('the card warns when binning used media was asked for', () => {
      const p = policy(tool(fakeDeps(), 'library_delete'));
      const card = syncConfirm(p)(
        { kind: 'media', ids: [ID], evenIfUsed: true },
        CTX,
      );
      expect(card.summary).toContain('scheduled or draft posts');
    });

    it('does not bin media a scheduled post uses unless evenIfUsed', async () => {
      const d = fakeDeps({
        usage: {
          getUsage: jest.fn(() =>
            Promise.resolve({
              items: [
                {
                  kind: 'post',
                  id: 'p1',
                  title: 'Launch day',
                  platform: 'instagram',
                  status: 'scheduled',
                },
              ],
              total: 1,
            }),
          ),
        },
      });
      const res = (await tool(d, 'library_delete').handler(
        { kind: 'media', ids: [ID] },
        CTX,
      )) as { deleted: number; blocked: unknown[] };
      expect(res.deleted).toBe(0);
      expect(res.blocked).toHaveLength(1);
      expect(d.items.softDelete).not.toHaveBeenCalled();

      await tool(d, 'library_delete').handler(
        { kind: 'media', ids: [ID], evenIfUsed: true },
        CTX,
      );
      expect(d.items.softDelete).toHaveBeenCalledWith('ws-1', ID, 'u1');
    });

    it('published-only usage does not block', async () => {
      const d = fakeDeps({
        usage: {
          getUsage: jest.fn(() =>
            Promise.resolve({
              items: [{ status: 'published', title: 't', platform: 'x' }],
              total: 1,
            }),
          ),
        },
      });
      const res = (await tool(d, 'library_delete').handler(
        { kind: 'media', ids: [ID] },
        CTX,
      )) as { deleted: number };
      expect(res.deleted).toBe(1);
    });

    it('bins each id in ctx.workspaceId and reports per-id failures', async () => {
      const d = fakeDeps();
      d.links.softDelete
        .mockResolvedValueOnce({ id: ID, name: 'a', type: 'link', tags: [] })
        .mockRejectedValueOnce(new Error('Saved link not found'));
      const res = (await tool(d, 'library_delete').handler(
        { kind: 'link', ids: [ID, ID2] },
        CTX,
      )) as { deleted: number; failed: { id: string }[] };
      expect(res.deleted).toBe(1);
      expect(res.failed).toEqual([{ id: ID2, reason: 'Saved link not found' }]);
      expect(d.links.softDelete).toHaveBeenCalledWith('ws-1', ID, 'u1');
      // Usage is only a media concept.
      expect(d.usage.getUsage).not.toHaveBeenCalled();
    });
  });

  describe('library_folder', () => {
    it('create and rename are R1 posts:draft; delete is R2 posts:publish, always confirm', () => {
      const t = tool(fakeDeps(), 'library_folder');
      expect(policy(t, { action: 'create' })).toEqual({
        access: 'posts:draft',
        risk: 'R1',
      });
      expect(policy(t, { action: 'rename' })).toEqual({
        access: 'posts:draft',
        risk: 'R1',
      });
      const del = policy(t, { action: 'delete' });
      expect(del).toMatchObject({
        access: 'posts:publish',
        risk: 'R2',
        alwaysConfirm: true,
      });
      expect(syncConfirm(del)({}, CTX).summary).toContain(
        'stay in the Library',
      );
    });

    it('creates a folder of the asked kind as ctx.userId', async () => {
      const d = fakeDeps();
      await tool(d, 'library_folder').handler(
        { action: 'create', name: 'Q1', kind: 'template' },
        CTX,
      );
      expect(d.categories.create).toHaveBeenCalledWith('ws-1', 'u1', {
        name: 'Q1',
        type: 'template',
      });
    });

    it('renames and deletes in ctx.workspaceId', async () => {
      const d = fakeDeps();
      await tool(d, 'library_folder').handler(
        { action: 'rename', folderId: ID, name: 'New' },
        CTX,
      );
      expect(d.categories.update).toHaveBeenCalledWith('ws-1', ID, {
        name: 'New',
      });
      await tool(d, 'library_folder').handler(
        { action: 'delete', folderId: ID },
        CTX,
      );
      expect(d.categories.delete).toHaveBeenCalledWith('ws-1', ID);
    });
  });

  describe('library_bin', () => {
    const t = () => tool(fakeDeps(), 'library_bin');

    it('list is R0, restore R1 posts:draft, delete_forever/empty R2 posts:publish always confirm', () => {
      expect(policy(t(), { action: 'list' })).toEqual({
        access: 'read',
        risk: 'R0',
      });
      expect(policy(t(), { action: 'restore' })).toEqual({
        access: 'posts:draft',
        risk: 'R1',
      });
      for (const action of ['delete_forever', 'empty']) {
        const p: ToolPolicy = policy(t(), { action });
        expect(p).toMatchObject({
          access: 'posts:publish',
          risk: 'R2',
          alwaysConfirm: true,
        });
        expect(
          syncConfirm(p)({ action, items: [{ kind: 'media', id: ID }] }, CTX)
            .summary,
        ).toContain('cannot be undone');
      }
    });

    it('lists the Bin of ctx.workspaceId', async () => {
      const d = fakeDeps();
      const res = (await tool(d, 'library_bin').handler(
        { action: 'list', kind: 'media' },
        CTX,
      )) as { items: { deletedBy: string | null }[] };
      expect(d.bin.list).toHaveBeenCalledWith('ws-1', {
        kind: 'media',
        limit: 20,
      });
      expect(res.items[0].deletedBy).toBe('Sam');
    });

    it('restores and deletes forever only the named items', async () => {
      const d = fakeDeps();
      const items = [{ kind: 'template', id: ID }];
      await tool(d, 'library_bin').handler({ action: 'restore', items }, CTX);
      expect(d.bin.restore).toHaveBeenCalledWith('ws-1', items);
      await tool(d, 'library_bin').handler(
        { action: 'delete_forever', items },
        CTX,
      );
      expect(d.bin.deleteForever).toHaveBeenCalledWith('ws-1', items);
      expect(d.bin.empty).not.toHaveBeenCalled();
    });

    it('empties the Bin of ctx.workspaceId', async () => {
      const d = fakeDeps();
      const res = (await tool(d, 'library_bin').handler(
        { action: 'empty' },
        CTX,
      )) as { deleted: number };
      expect(d.bin.empty).toHaveBeenCalledWith('ws-1');
      expect(res.deleted).toBe(7);
    });

    it('restore with no items writes nothing', async () => {
      const d = fakeDeps();
      await tool(d, 'library_bin').handler({ action: 'restore' }, CTX);
      expect(d.bin.restore).not.toHaveBeenCalled();
    });
  });
});
