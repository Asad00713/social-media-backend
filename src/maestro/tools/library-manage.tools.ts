import { z } from 'zod';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { ToolPolicy } from './tool-policy';
import type { MediaItemService } from '../../media-library/services/media-item.service';
import type { TemplateService } from '../../media-library/services/template.service';
import type { TextSnippetService } from '../../media-library/services/text-snippet.service';
import type { SavedLinkService } from '../../media-library/services/saved-link.service';
import type { CategoryService } from '../../media-library/services/category.service';
import type { RecycleBinService } from '../../media-library/services/recycle-bin.service';
import type { MediaUsageService } from '../../media-library/services/media-usage.service';
import type { LibraryIngestService } from '../../media-library/services/library-ingest.service';
import { FOLDER_KINDS } from '../../media-library/lib/folder-kind';
import { BIN_KINDS, type BinKind } from '../../media-library/dto/contract';
import {
  REFERENCE_USAGE_HINT,
  withReferences,
  type EntityReference,
} from './references';

/**
 * Library writes: import, edit, bin, folders and the Bin itself.
 *
 * Each action runs the same service call (and the same role) as the REST
 * route behind the Library screen's button for it — media-library.controller
 * and library-upload.controller. Nothing here goes over HTTP.
 *
 * Risk follows the controller's own split: moving something to the Bin is
 * reversible for 30 days but still an always-confirm delete (owner decision
 * 2026-12-24); deleting a folder, deleting from the Bin and emptying it are
 * `posts:publish` on REST and final here too.
 */

export interface LibraryManageDeps {
  ingest: Pick<LibraryIngestService, 'ingestRemoteUrl'>;
  /**
   * Unsplash's download ping (UnsplashService.trackDownload). Their API terms
   * require it when a photo is actually used; optional so a build without it
   * still imports.
   */
  trackStockDownload?: (downloadLocation: string) => Promise<void>;
  items: Pick<MediaItemService, 'findOne' | 'update' | 'softDelete'>;
  templates: Pick<TemplateService, 'findOne' | 'update' | 'softDelete'>;
  snippets: Pick<TextSnippetService, 'findOne' | 'update' | 'softDelete'>;
  links: Pick<SavedLinkService, 'findOne' | 'update' | 'softDelete'>;
  usage: Pick<MediaUsageService, 'getUsage'>;
  categories: Pick<CategoryService, 'create' | 'update' | 'delete'>;
  bin: Pick<RecycleBinService, 'list' | 'restore' | 'deleteForever' | 'empty'>;
}

const ITEM_KINDS = ['media', 'template', 'snippet', 'link'] as const;
type ItemKind = (typeof ITEM_KINDS)[number];

/** How many ids one call may touch — a chat request, not a bulk job. */
const MAX_IDS = 50;
const BIN_DEFAULT_LIMIT = 20;

const NOUN: Record<ItemKind, [string, string]> = {
  media: ['media item', 'media items'],
  template: ['template', 'templates'],
  snippet: ['snippet', 'snippets'],
  link: ['saved link', 'saved links'],
};

function plural(n: number, kind: ItemKind): string {
  return `${n} ${NOUN[kind][n === 1 ? 0 : 1]}`;
}

/** A trimmed string argument, or '' — never String(object). */
function textArg(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter(Boolean);
}

function idList(value: unknown): string[] {
  return [...new Set(stringList(value))].slice(0, MAX_IDS);
}

interface NamedRow {
  id: string;
  name: string;
  type?: string | null;
  tags?: string[] | null;
}

function chip(row: NamedRow, status: string): EntityReference {
  return { kind: 'media', id: row.id, label: row.name, status };
}

/** The error message a service threw, for a per-id failure list. */
function reason(err: unknown): string {
  return err instanceof Error ? err.message : 'failed';
}

const DRAFT: ToolPolicy = { access: 'posts:draft', risk: 'R1' };

export function createLibraryManageTools(
  deps: LibraryManageDeps,
): AgentToolDefinition[] {
  const store = {
    media: deps.items,
    template: deps.templates,
    snippet: deps.snippets,
    link: deps.links,
  } as const;

  /** findOne on the kind's service; every one of them throws on a miss. */
  async function current(
    kind: ItemKind,
    ctx: ToolContext,
    id: string,
  ): Promise<NamedRow> {
    return (await store[kind].findOne(ctx.workspaceId, id)) as NamedRow;
  }

  /** Media ids used by a scheduled or draft post / campaign slot. */
  async function usedIds(
    ctx: ToolContext,
    ids: string[],
  ): Promise<{ id: string; uses: string[] }[]> {
    const out: { id: string; uses: string[] }[] = [];
    for (const id of ids) {
      const u = await deps.usage.getUsage(ctx.workspaceId, id);
      const live = u.items.filter(
        (e) => e.status === 'scheduled' || e.status === 'draft',
      );
      if (live.length > 0) {
        out.push({
          id,
          uses: live.map((e) => `${e.title} (${e.status}, ${e.platform})`),
        });
      }
    }
    return out;
  }

  return [
    {
      name: 'library_import',
      description:
        "Add a picture or video to the workspace's own Library from a link: a URL " +
        'the user gave, a chat attachment URL, or a stock photo picked from ' +
        'search_media (pass its fullUrl, and for Unsplash its downloadLocation). ' +
        'Documents (PDF, slides) cannot be imported this way — the user uploads ' +
        'those in the Library. Optionally names it, files it in a folder and tags it.\n\n' +
        REFERENCE_USAGE_HINT,
      inputSchema: {
        source: z
          .enum(['url', 'attachment', 'stock'])
          .describe('Where the link came from.'),
        url: z
          .string()
          .url()
          .max(2048)
          .describe('The https:// link to the image or video file.'),
        downloadLocation: z
          .string()
          .optional()
          .describe(
            "Stock from Unsplash only: the result's downloadLocation, so the photographer is credited.",
          ),
        name: z.string().max(255).optional(),
        altText: z.string().max(1000).optional(),
        folderId: z
          .string()
          .uuid()
          .optional()
          .describe('A media folder id from search_library kind folder.'),
        tags: z.array(z.string().max(100)).max(20).optional(),
        type: z
          .enum(['image', 'video'])
          .optional()
          .describe('Omit to let the server detect it.'),
      },
      policy: DRAFT,
      handler: async (args, ctx) => {
        const url = textArg(args.url);
        // The DTO's @IsUrl, plus https: the ingest refuses anything else, and
        // saying so here gives the model a sentence instead of a 400.
        if (!/^https:\/\//i.test(url)) {
          return {
            imported: false,
            message: `"${url}" is not an https:// link. Only public https links can be imported.`,
          };
        }

        const tags = stringList(args.tags);
        const folderId = textArg(args.folderId);
        const { upload, libraryItem } = await deps.ingest.ingestRemoteUrl({
          workspaceId: ctx.workspaceId,
          userId: ctx.userId,
          url,
          resourceType:
            args.type === 'image' || args.type === 'video'
              ? args.type
              : undefined,
          tags: tags.length ? tags : undefined,
          categoryId: folderId || undefined,
        });

        if (!libraryItem) {
          return {
            imported: false,
            message:
              'The file was stored but no Library item was created. Ask the user to check the Library.',
          };
        }

        // Unsplash's terms: ping their download endpoint when a photo is used.
        // Non-fatal, like the REST `stock/track` route.
        const downloadLocation = textArg(args.downloadLocation);
        if (
          args.source === 'stock' &&
          downloadLocation &&
          deps.trackStockDownload
        ) {
          await deps
            .trackStockDownload(downloadLocation)
            .catch(() => undefined);
        }

        const name = textArg(args.name);
        const altText = textArg(args.altText);
        const item =
          name || altText
            ? await deps.items.update(ctx.workspaceId, libraryItem.id, {
                ...(name ? { name } : {}),
                ...(altText ? { altText } : {}),
              })
            : libraryItem;

        return withReferences(
          {
            imported: true,
            id: item.id,
            name: item.name,
            type: item.type,
            sizeBytes: upload.bytes ?? null,
            section: 'type-image',
          },
          [chip(item, item.type)],
        );
      },
    },

    {
      name: 'library_update',
      description:
        'Change one item in the workspace Library: rename it, set or clear its alt ' +
        'text (media only), add or remove tags, star or unstar it, or move it to ' +
        'another folder (folderId null takes a media item out of its folder). ' +
        'Only the fields given change. Pixel editing (crop, filters) is not ' +
        'possible here — the user does that in the editor.\n\n' +
        REFERENCE_USAGE_HINT,
      inputSchema: {
        kind: z.enum(ITEM_KINDS),
        id: z.string().uuid().describe('The item id from search_library.'),
        name: z.string().min(1).max(255).optional(),
        altText: z
          .string()
          .max(1000)
          .nullable()
          .optional()
          .describe('Media only. null clears it.'),
        addTags: z.array(z.string().max(100)).max(20).optional(),
        removeTags: z.array(z.string().max(100)).max(20).optional(),
        starred: z.boolean().optional(),
        folderId: z
          .string()
          .uuid()
          .nullable()
          .optional()
          .describe(
            'Folder to move it to (same kind of folder). null = no folder; media only.',
          ),
      },
      policy: DRAFT,
      handler: async (args, ctx) => {
        const kind = args.kind as ItemKind;
        const id = textArg(args.id);
        const dto: Record<string, unknown> = {};

        const name = textArg(args.name);
        if (name) dto.name = name;
        if (typeof args.starred === 'boolean') dto.isStarred = args.starred;

        if (args.altText !== undefined) {
          if (kind !== 'media') {
            return {
              updated: false,
              message: 'Only media items have alt text.',
            };
          }
          dto.altText = args.altText === null ? null : textArg(args.altText);
        }

        if (args.folderId !== undefined) {
          if (args.folderId === null && kind !== 'media') {
            return {
              updated: false,
              message:
                'Only a media item can be taken out of its folder here. Move it to another folder instead.',
            };
          }
          dto.categoryId = args.folderId;
        }

        const add = stringList(args.addTags);
        const remove = new Set(
          stringList(args.removeTags).map((t) => t.toLowerCase()),
        );
        // Tags are replaced whole by every service, so the change is merged
        // over the item's current tags — never a blind overwrite.
        if (add.length || remove.size) {
          const row = await current(kind, ctx, id);
          const merged = [...(row.tags ?? []), ...add].filter(
            (t) => !remove.has(t.toLowerCase()),
          );
          dto.tags = [
            ...new Map(merged.map((t) => [t.toLowerCase(), t])).values(),
          ];
        }

        if (Object.keys(dto).length === 0) {
          return {
            updated: false,
            message: 'Nothing to change. Say what should change on the item.',
          };
        }

        const row = (await (
          store[kind].update as (
            workspaceId: string,
            id: string,
            dto: Record<string, unknown>,
          ) => Promise<unknown>
        )(ctx.workspaceId, id, dto)) as NamedRow;

        return withReferences(
          {
            updated: true,
            id: row.id,
            name: row.name,
            changed: Object.keys(dto),
            tags: row.tags ?? [],
          },
          [chip(row, row.type ?? kind)],
        );
      },
    },

    {
      name: 'library_delete',
      description:
        'Move Library items to the Bin (restorable for 30 days from library_bin). ' +
        'Always asks the user to approve a card first. A media item used by a ' +
        'scheduled or draft post is not binned unless evenIfUsed is true — the ' +
        'tool says which posts use it; tell the user and only retry with ' +
        'evenIfUsed when they agree.',
      inputSchema: {
        kind: z.enum(ITEM_KINDS),
        ids: z.array(z.string().uuid()).min(1).max(MAX_IDS),
        evenIfUsed: z
          .boolean()
          .optional()
          .describe(
            'Bin media even though scheduled or draft posts use it. Only after the user said so.',
          ),
      },
      policy: {
        access: 'posts:draft',
        risk: 'R2',
        alwaysConfirm: true,
        confirm: (args) => {
          const kind = (args.kind as ItemKind) ?? 'media';
          const n = idList(args.ids).length;
          const used =
            args.evenIfUsed === true
              ? ' Some of them are used by scheduled or draft posts, which can lose that media once the Bin is emptied.'
              : '';
          return {
            summary: `Move ${plural(n, kind)} to the Bin? They can be restored for 30 days.${used}`,
            yesLabel: 'Yes, move to Bin',
          };
        },
      },
      handler: async (args, ctx) => {
        const kind = args.kind as ItemKind;
        const ids = idList(args.ids);
        if (ids.length === 0) {
          return { deleted: 0, message: 'No item ids were given.' };
        }

        // The Bin route itself does not check usage; Maestro does, so a chat
        // request never silently pulls the picture out of a scheduled post.
        if (kind === 'media' && args.evenIfUsed !== true) {
          const used = await usedIds(ctx, ids);
          if (used.length > 0) {
            return {
              deleted: 0,
              blocked: used,
              message:
                'Nothing was moved. These items are used by scheduled or draft posts. Tell the user which, and only call again with evenIfUsed true if they still want them binned.',
            };
          }
        }

        const done: { id: string; name: string }[] = [];
        const failed: { id: string; reason: string }[] = [];
        for (const id of ids) {
          try {
            const row = (await store[kind].softDelete(
              ctx.workspaceId,
              id,
              ctx.userId,
            )) as NamedRow;
            done.push({ id: row.id, name: row.name });
          } catch (err) {
            failed.push({ id, reason: reason(err) });
          }
        }
        return {
          deleted: done.length,
          items: done,
          failed,
          restoreWith: 'library_bin action restore',
        };
      },
    },

    {
      name: 'library_folder',
      description:
        'Create, rename or delete a Library folder. A folder holds one kind of ' +
        'content (media, template, text_snippet or link). Deleting a folder keeps ' +
        'its items (they become unfiled) and always asks the user to approve a card first.',
      inputSchema: {
        action: z.enum(['create', 'rename', 'delete']),
        folderId: z
          .string()
          .uuid()
          .optional()
          .describe('For rename and delete.'),
        name: z.string().min(1).max(100).optional(),
        kind: z
          .enum(FOLDER_KINDS)
          .optional()
          .describe('For create. Defaults to media.'),
      },
      policy: (args) =>
        args.action === 'delete'
          ? {
              access: 'posts:publish',
              risk: 'R2',
              alwaysConfirm: true,
              confirm: () => ({
                summary:
                  'Delete this Library folder? Its items stay in the Library, outside any folder.',
                yesLabel: 'Yes, delete folder',
              }),
            }
          : DRAFT,
      handler: async (args, ctx) => {
        const action = args.action as 'create' | 'rename' | 'delete';
        const name = textArg(args.name);
        const folderId = textArg(args.folderId);

        if (action === 'create') {
          if (!name) return { done: false, message: 'A folder needs a name.' };
          const kind =
            (args.kind as (typeof FOLDER_KINDS)[number] | undefined) ?? 'media';
          const folder = await deps.categories.create(
            ctx.workspaceId,
            ctx.userId,
            { name, type: kind },
          );
          return { done: true, action, id: folder.id, name: folder.name, kind };
        }

        if (!folderId) {
          return { done: false, message: 'Which folder? Pass its folderId.' };
        }

        if (action === 'rename') {
          if (!name) return { done: false, message: 'Give the new name.' };
          const folder = await deps.categories.update(
            ctx.workspaceId,
            folderId,
            { name },
          );
          return { done: true, action, id: folder.id, name: folder.name };
        }

        await deps.categories.delete(ctx.workspaceId, folderId);
        return { done: true, action, id: folderId };
      },
    },

    {
      name: 'library_bin',
      description:
        "The Library's Bin. list shows what was deleted and when it is purged; " +
        'restore puts items back. delete_forever and empty delete for good and ' +
        'cannot be undone — they always ask the user to approve a card first.',
      inputSchema: {
        action: z.enum(['list', 'restore', 'delete_forever', 'empty']),
        kind: z
          .enum(BIN_KINDS)
          .optional()
          .describe('list only: one kind of item.'),
        items: z
          .array(z.object({ kind: z.enum(BIN_KINDS), id: z.string().uuid() }))
          .min(1)
          .max(MAX_IDS)
          .optional()
          .describe('For restore and delete_forever: ids from list.'),
        limit: z.number().int().min(1).max(50).optional(),
      },
      policy: (args) => {
        switch (args.action) {
          case 'restore':
            return DRAFT;
          case 'delete_forever':
            return {
              access: 'posts:publish',
              risk: 'R2',
              alwaysConfirm: true,
              confirm: (a) => {
                const n = Array.isArray(a.items) ? a.items.length : 0;
                return {
                  summary: `Delete ${n} ${n === 1 ? 'item' : 'items'} from the Bin forever? Files are removed and this cannot be undone.`,
                  yesLabel: 'Yes, delete forever',
                };
              },
            };
          case 'empty':
            return {
              access: 'posts:publish',
              risk: 'R2',
              alwaysConfirm: true,
              confirm: () => ({
                summary:
                  'Empty the Bin? Everything in it is deleted forever and this cannot be undone.',
                yesLabel: 'Yes, empty Bin',
              }),
            };
          default:
            return { access: 'read', risk: 'R0' };
        }
      },
      handler: async (args, ctx) => {
        const action = args.action as
          | 'list'
          | 'restore'
          | 'delete_forever'
          | 'empty';

        if (action === 'list') {
          const page = await deps.bin.list(ctx.workspaceId, {
            kind: args.kind as BinKind | undefined,
            limit:
              typeof args.limit === 'number' ? args.limit : BIN_DEFAULT_LIMIT,
          });
          return {
            total: page.total,
            countsByKind: page.countsByKind,
            items: page.items.map((r) => ({
              kind: r.kind,
              id: r.id,
              name: r.name,
              type: r.type,
              deletedAt: r.deletedAt,
              deletedBy: r.deletedBy?.name ?? null,
              purgeAt: r.purgeAt,
            })),
          };
        }

        if (action === 'empty') {
          const { deleted } = await deps.bin.empty(ctx.workspaceId);
          return { done: true, action, deleted };
        }

        const items = (Array.isArray(args.items) ? args.items : [])
          .filter(
            (i): i is { kind: BinKind; id: string } =>
              typeof i === 'object' &&
              i !== null &&
              BIN_KINDS.includes((i as { kind: BinKind }).kind) &&
              typeof (i as { id: unknown }).id === 'string',
          )
          .slice(0, MAX_IDS);
        if (items.length === 0) {
          return {
            done: false,
            message: 'Which items? Pass them from library_bin list.',
          };
        }

        if (action === 'restore') {
          const { restored } = await deps.bin.restore(ctx.workspaceId, items);
          return { done: true, action, restored, asked: items.length };
        }
        const { deleted } = await deps.bin.deleteForever(
          ctx.workspaceId,
          items,
        );
        return { done: true, action, deleted, asked: items.length };
      },
    },
  ];
}
