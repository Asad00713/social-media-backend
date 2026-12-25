/**
 * Which picture Maestro made the user picked, when their message names one.
 *
 * A checkpoint ("which image?") shows generated pictures with a "Use this"
 * button (`selectable: true`). The pick comes back the way a stock-photo pick
 * from search_media does: as the user's next chat message, carrying the
 * picture's URL ("Use this image in a post:\n1. https://…"). A stock photo's
 * URL is all a post needs; a generated picture is a Library item, and
 * compose_post wants its `libraryItemId` — which the replayed transcript does
 * not carry, because past tool results are not replayed.
 *
 * So the server resolves it: every picture the recent replies made is known
 * from their metadata (`maestroGeneratedImages` / `…Batches`), and a user
 * message whose text holds one's URL or libraryItemId gets a short note
 * naming it. The model then never has to guess which picture was meant.
 */

import type {
  MaestroGeneratedImage,
  MaestroGeneratedImageBatch,
} from './generated-images';

/** One picture a past reply made, as a pick can name it. */
export interface KnownGeneratedImage {
  libraryItemId: string;
  url: string;
  prompt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The pictures one stored assistant message made, in order. */
export function generatedImagesOf(metadata: unknown): KnownGeneratedImage[] {
  if (!isRecord(metadata)) return [];
  const out: KnownGeneratedImage[] = [];
  const add = (prompt: unknown, image: unknown) => {
    if (!isRecord(image)) return;
    const url = typeof image.url === 'string' ? image.url : '';
    const id =
      typeof image.libraryItemId === 'string' ? image.libraryItemId : '';
    if (!url || !id) return;
    out.push({
      libraryItemId: id,
      url,
      prompt: typeof prompt === 'string' ? prompt : '',
    });
  };
  const singles = metadata.maestroGeneratedImages as
    | MaestroGeneratedImage[]
    | undefined;
  if (Array.isArray(singles)) {
    for (const s of singles) if (isRecord(s) && s.ok) add(s.prompt, s.image);
  }
  const batches = metadata.maestroGeneratedImageBatches as
    | MaestroGeneratedImageBatch[]
    | undefined;
  if (Array.isArray(batches)) {
    for (const b of batches) {
      if (!isRecord(b) || !Array.isArray(b.items)) continue;
      for (const item of b.items as unknown[]) {
        if (isRecord(item) && item.ok) add(item.prompt, item.image);
      }
    }
  }
  return out;
}

/**
 * The known pictures a user message names, by URL or libraryItemId, in the
 * order the message names them; each once.
 */
export function generatedImagePicksIn(
  text: string,
  known: readonly KnownGeneratedImage[],
): KnownGeneratedImage[] {
  if (!text || known.length === 0) return [];
  const hits: { at: number; image: KnownGeneratedImage }[] = [];
  const seen = new Set<string>();
  for (const image of known) {
    if (seen.has(image.libraryItemId)) continue;
    const byUrl = text.indexOf(image.url);
    const byId = text.indexOf(image.libraryItemId);
    const at =
      byUrl === -1 ? byId : byId === -1 ? byUrl : Math.min(byUrl, byId);
    if (at === -1) continue;
    seen.add(image.libraryItemId);
    hits.push({ at, image });
  }
  return hits.sort((a, b) => a.at - b.at).map((h) => h.image);
}

/** The note added to a user message that picked generated pictures. */
export function generatedImagePickNote(
  picks: readonly KnownGeneratedImage[],
): string {
  const list = picks
    .map(
      (p, i) =>
        `${i + 1}. libraryItemId ${p.libraryItemId}` +
        (p.prompt ? ` ("${p.prompt}")` : ''),
    )
    .join('; ');
  const what = picks.length === 1 ? 'this picture' : 'these pictures';
  return `[The user picked ${what} you made: ${list}. Use it by its libraryItemId (compose_post media [{ libraryItemId }]); do not make or search for another.]`;
}

/** A user message's text with the note for any generated picture it picks. */
export function withGeneratedImagePicks(
  text: string,
  known: readonly KnownGeneratedImage[],
): string {
  const picks = generatedImagePicksIn(text, known);
  if (picks.length === 0) return text;
  const note = generatedImagePickNote(picks);
  return text ? `${text}\n${note}` : note;
}

/**
 * The note a past reply's pictures add to the replayed transcript: their
 * Library ids in the order shown, so "the second one" — typed, or on a chat
 * bridge where there is no button — can be resolved too.
 */
export function generatedImagesHistoryNote(
  images: readonly KnownGeneratedImage[],
): string {
  const list = images
    .map(
      (p, i) =>
        `${i + 1}. libraryItemId ${p.libraryItemId}` +
        (p.prompt ? ` ("${p.prompt}")` : ''),
    )
    .join('; ');
  return `[Pictures made above, in the order shown (ids for tool use only, do not paste in replies): ${list}]`;
}
