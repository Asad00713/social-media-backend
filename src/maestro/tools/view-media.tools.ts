import { Logger } from '@nestjs/common';
import { z } from 'zod';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { READ, type ToolPolicy } from './tool-policy';
import { ToolResultWithImages, type ToolImage } from './run-tool';
import { isThreadsOrUnknown, THREADS_WITHHELD_NOTE } from './threads-filter';
import { fetchPublicMedia } from '../../common/net/public-fetch';
import { toVisionJpeg } from '../../media/image-tools';

/**
 * view_media: Maestro LOOKS at the workspace's own pictures — Library items,
 * or the media of one of its posts — so it can describe them, caption them
 * or judge them against a platform's rules.
 *
 * The pictures go to the model as image content blocks of the tool result
 * (ToolResultWithImages): the Messages API takes image blocks in a
 * tool_result's content, and the Agent SDK passes an MCP tool's image
 * content (`{ type: 'image', data, mimeType }`) to the model the same way.
 * The JSON result (what the chat and the logs see) names them only.
 *
 * - Workspace-scoped: every lookup is by (workspaceId, id); another
 *   workspace's id is "not found", never a picture.
 * - Threads never reaches Anthropic: a post whose only channel is Threads is
 *   refused (the user's own media, but the rule is applied whole).
 * - Fetched through the SSRF guard the attachment path uses
 *   (fetchPublicMedia: public hosts only, every redirect re-checked, body
 *   capped at 5 MB), then shrunk to the vision JPEG (long edge ≤ 1024) the
 *   rest of the app gives a model.
 * - A video gives its thumbnail when it has one, else a note.
 */

export const MAX_VIEW_IMAGES = 4;
export const MAX_VIEW_IMAGE_BYTES = 5 * 1024 * 1024;

const POLICY: ToolPolicy = READ;

const logger = new Logger('MaestroViewMedia');

/** A Library media row, as much as this tool reads. */
interface LibraryMediaRow {
  id: string;
  name?: string | null;
  type?: string | null;
  fileUrl?: string | null;
  thumbnailUrl?: string | null;
  isDeleted?: boolean | null;
}

/** One media entry of a post. */
interface PostMediaEntry {
  url?: string;
  type?: string;
  thumbnailUrl?: string;
}

interface PostRowLite {
  id: string;
  mediaItems?: PostMediaEntry[] | null;
  targets?: unknown;
  platformContent?: unknown;
}

export interface ViewMediaToolDeps {
  /** MediaItemService: throws (NotFound) for an id outside the workspace. */
  items: {
    findOne(workspaceId: string, id: string): Promise<LibraryMediaRow | null>;
  };
  /** PostService: throws (NotFound) for a post outside the workspace. */
  posts: {
    getPost(postId: string, workspaceId: string): Promise<PostRowLite>;
  };
  /**
   * The picture at a URL, ready for the model, or null when it cannot be
   * read. Defaults to the SSRF-guarded fetch + vision JPEG; a seam for specs.
   */
  loadImage?: (url: string) => Promise<ToolImage | null>;
}

/** One picture the model was shown. `index` is its order in the images. */
export interface ViewedImage {
  index: number;
  source: 'library' | 'post';
  libraryItemId?: string;
  name?: string;
  /** The picture, or a video's thumbnail. */
  kind: 'image' | 'video_thumbnail';
  url: string;
}

export type ViewMediaResult =
  | { kind: 'media_view'; ok: true; images: ViewedImage[]; notes: string[] }
  | { kind: 'media_view'; ok: false; message: string; notes?: string[] };

/** Default image loader: the attachment path's guard, then the vision JPEG. */
export async function loadImageForModel(
  url: string,
): Promise<ToolImage | null> {
  try {
    const res = await fetchPublicMedia(url, {
      maxBytes: MAX_VIEW_IMAGE_BYTES,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length === 0) return null;
    // Decoding proves it is a picture (whatever the server called it) and
    // gives the model the same small JPEG the rest of the app sends.
    const jpeg = await toVisionJpeg(bytes);
    return { mediaType: 'image/jpeg', data: jpeg.toString('base64') };
  } catch (err) {
    logger.warn(`could not load an image: ${String(err)}`);
    return null;
  }
}

interface Candidate {
  source: 'library' | 'post';
  libraryItemId?: string;
  name?: string;
  kind: 'image' | 'video_thumbnail';
  url: string;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** The picture of a media entry: itself, a video's thumbnail, or a note. */
function pictureOf(
  type: string,
  url: string,
  thumbnailUrl: string,
): { kind: Candidate['kind']; url: string } | { note: string } {
  if (type === 'video') {
    return thumbnailUrl
      ? { kind: 'video_thumbnail', url: thumbnailUrl }
      : { note: 'has no thumbnail to look at (videos cannot be watched)' };
  }
  if (type === 'image' || type === 'gif' || type === 'carousel') {
    return url ? { kind: 'image', url } : { note: 'has no file' };
  }
  return { note: 'is not an image' };
}

async function libraryCandidates(
  deps: ViewMediaToolDeps,
  ids: string[],
  ctx: ToolContext,
  notes: string[],
): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const id of ids) {
    let row: LibraryMediaRow | null = null;
    try {
      row = await deps.items.findOne(ctx.workspaceId, id);
    } catch {
      row = null;
    }
    if (!row || row.id !== id) {
      notes.push(`Library item ${id} was not found in this workspace.`);
      continue;
    }
    if (row.isDeleted) {
      notes.push(`Library item ${id} is in the bin.`);
      continue;
    }
    const name = str(row.name) || undefined;
    const pic = pictureOf(
      str(row.type),
      str(row.fileUrl),
      str(row.thumbnailUrl),
    );
    if ('note' in pic) {
      notes.push(`Library item ${name ?? id} ${pic.note}.`);
      continue;
    }
    out.push({
      source: 'library',
      libraryItemId: id,
      ...(name ? { name } : {}),
      ...pic,
    });
  }
  return out;
}

/** Target platforms of a post. */
function platformsOf(post: PostRowLite): unknown[] {
  return Array.isArray(post.targets)
    ? (post.targets as { platform?: unknown }[]).map((t) => t?.platform)
    : [];
}

/**
 * The post's media: the shared list, else the first non-Threads channel's
 * own list (per-channel media lives on the target or in platformContent).
 */
function postMedia(post: PostRowLite): PostMediaEntry[] {
  if (Array.isArray(post.mediaItems) && post.mediaItems.length) {
    return post.mediaItems;
  }
  const lists: unknown[] = [];
  if (Array.isArray(post.targets)) {
    for (const t of post.targets as Record<string, unknown>[]) {
      if (isThreadsOrUnknown(t?.platform)) continue;
      const ov = t?.contentOverride as { mediaItems?: unknown } | undefined;
      lists.push(ov?.mediaItems);
    }
  }
  if (post.platformContent && typeof post.platformContent === 'object') {
    for (const [platform, content] of Object.entries(
      post.platformContent as Record<string, { mediaItems?: unknown }>,
    )) {
      if (isThreadsOrUnknown(platform)) continue;
      lists.push(content?.mediaItems);
    }
  }
  const found = lists.find((l) => Array.isArray(l) && l.length > 0);
  return (found as PostMediaEntry[] | undefined) ?? [];
}

async function viewMedia(
  deps: ViewMediaToolDeps,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ViewMediaResult | ToolResultWithImages> {
  const ids = Array.isArray(args.libraryItemIds)
    ? [...new Set(args.libraryItemIds.map(str).filter(Boolean))]
    : [];
  const postId = str(args.postId);
  if (ids.length === 0 && !postId) {
    return {
      kind: 'media_view',
      ok: false,
      message: 'Say which pictures to look at: libraryItemIds or a postId.',
    };
  }
  if (ids.length > MAX_VIEW_IMAGES) {
    return {
      kind: 'media_view',
      ok: false,
      message: `At most ${MAX_VIEW_IMAGES} pictures at a time (${ids.length} given).`,
    };
  }

  const notes: string[] = [];
  const candidates = await libraryCandidates(deps, ids, ctx, notes);

  if (postId) {
    let post: PostRowLite;
    try {
      post = await deps.posts.getPost(postId, ctx.workspaceId);
    } catch {
      return {
        kind: 'media_view',
        ok: false,
        message: 'Post not found in this workspace.',
      };
    }
    const platforms = platformsOf(post);
    if (platforms.length > 0 && platforms.every(isThreadsOrUnknown)) {
      return {
        kind: 'media_view',
        ok: false,
        message: `This post goes to Threads only. ${THREADS_WITHHELD_NOTE}`,
      };
    }
    const media = postMedia(post);
    if (media.length === 0) notes.push('The post has no media.');
    for (const [i, m] of media.entries()) {
      const pic = pictureOf(str(m?.type), str(m?.url), str(m?.thumbnailUrl));
      if ('note' in pic) {
        notes.push(`Post media ${i + 1} ${pic.note}.`);
        continue;
      }
      candidates.push({ source: 'post', ...pic });
    }
  }

  if (candidates.length > MAX_VIEW_IMAGES) {
    notes.push(
      `Only the first ${MAX_VIEW_IMAGES} of ${candidates.length} pictures were shown.`,
    );
  }
  const load = deps.loadImage ?? loadImageForModel;
  const images: ToolImage[] = [];
  const viewed: ViewedImage[] = [];
  for (const c of candidates.slice(0, MAX_VIEW_IMAGES)) {
    const image = await load(c.url);
    if (!image) {
      notes.push(
        `${c.name ?? (c.source === 'post' ? 'A post picture' : 'A library item')} could not be read (missing, not an image, or over 5 MB).`,
      );
      continue;
    }
    viewed.push({ index: images.length, ...c });
    images.push(image);
  }

  if (images.length === 0) {
    return {
      kind: 'media_view',
      ok: false,
      message: 'There was no picture to look at.',
      notes,
    };
  }
  return new ToolResultWithImages(
    { kind: 'media_view', ok: true, images: viewed, notes },
    images,
  );
}

export function createViewMediaTools(
  deps: ViewMediaToolDeps,
): AgentToolDefinition[] {
  return [
    {
      name: 'view_media',
      description:
        "LOOK at the workspace's own pictures: up to 4 Library items (ids from " +
        'search_library), or the media of one of its posts (postId). The ' +
        'pictures come back to you as images you can see, so you can describe ' +
        'them, write a caption for them, or check them against a platform. A ' +
        "video gives its thumbnail if it has one. A Threads-only post's media " +
        'is not shared with you. Read-only; the user does not see this call ' +
        'as a picture, so say what you saw.',
      inputSchema: {
        libraryItemIds: z
          .array(z.string().min(1).max(100))
          .max(MAX_VIEW_IMAGES)
          .optional()
          .describe('Library media ids (search_library / get_library_item).'),
        postId: z
          .string()
          .max(100)
          .optional()
          .describe('A post id whose media to look at.'),
      },
      policy: POLICY,
      handler: (args, ctx) => viewMedia(deps, args, ctx),
    },
  ];
}
