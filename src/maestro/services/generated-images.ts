/**
 * The generate_image results a Maestro reply keeps, so the picture it drew
 * is still there on reload.
 *
 * Stored in message metadata as `maestroGeneratedImages`: one entry per
 * generate_image call of the turn, in order, success or failure. Built field
 * by field from the tool result, so nothing else on it (and never the
 * enhanced prompt, which the tool does not return anyway) is stored.
 */

export interface MaestroGeneratedImage {
  /** The person's own words. */
  prompt: string;
  ok: boolean;
  image?: {
    url: string;
    width: number;
    height: number;
    libraryItemId: string;
    model: string;
    aspect: string;
  };
  message?: string;
  /** A logo was asked for, but the brand kit has none. */
  logoMissing?: true;
  /** Made at a checkpoint: the chat offers "Use this" on it. */
  selectable?: true;
  /** The tool call that made it (the id the live SSE events carry). */
  toolCallId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) ? v : 0;

/** The entry to store for one tool result, or null when it is not generate_image's. */
export function generatedImageOf(
  tool: string | undefined,
  data: unknown,
): MaestroGeneratedImage | null {
  if (tool !== 'generate_image' || !isRecord(data)) return null;
  if (data.kind !== 'generated_image') return null;
  const prompt = str(data.prompt);
  if (data.ok === true && isRecord(data.image) && str(data.image.url)) {
    const i = data.image;
    return {
      prompt,
      ok: true,
      image: {
        url: str(i.url),
        width: num(i.width),
        height: num(i.height),
        libraryItemId: str(i.libraryItemId),
        model: str(i.model),
        aspect: str(i.aspect),
      },
      ...(data.logoMissing === true ? { logoMissing: true as const } : {}),
      ...(data.selectable === true ? { selectable: true as const } : {}),
    };
  }
  return {
    prompt,
    ok: false,
    message: str(data.message) || 'The image could not be made.',
  };
}

/** One image of a stored batch. `index` is 0-based. */
export interface MaestroGeneratedBatchItem {
  index: number;
  prompt: string;
  ok: boolean;
  image?: NonNullable<MaestroGeneratedImage['image']>;
  message?: string;
  logoMissing?: true;
}

/** One generate_images call, as `maestroGeneratedImageBatches` stores it. */
export interface MaestroGeneratedImageBatch {
  items: MaestroGeneratedBatchItem[];
  /** Made at a checkpoint: the chat offers "Use this" on each picture. */
  selectable?: true;
  /** The tool call that made it (the id the live SSE events carry). */
  toolCallId?: string;
}

/**
 * The entry to store for a generate_images result, or null when it is not
 * one, or the batch never ran (refused before starting: nothing to draw,
 * and the reply already says why).
 */
export function generatedImageBatchOf(
  tool: string | undefined,
  data: unknown,
): MaestroGeneratedImageBatch | null {
  if (tool !== 'generate_images' || !isRecord(data)) return null;
  if (data.kind !== 'generated_images' || data.ok !== true) return null;
  if (!Array.isArray(data.items)) return null;
  const items: MaestroGeneratedBatchItem[] = [];
  for (const raw of data.items as unknown[]) {
    if (!isRecord(raw)) continue;
    const index = num(raw.index);
    const prompt = str(raw.prompt);
    const image = isRecord(raw.image) ? raw.image : null;
    if (raw.ok === true && image && str(image.url)) {
      items.push({
        index,
        prompt,
        ok: true,
        image: {
          url: str(image.url),
          width: num(image.width),
          height: num(image.height),
          libraryItemId: str(image.libraryItemId),
          model: str(image.model),
          aspect: str(image.aspect),
        },
        ...(raw.logoMissing === true ? { logoMissing: true as const } : {}),
      });
    } else {
      items.push({
        index,
        prompt,
        ok: false,
        message: str(raw.message) || 'The image could not be made.',
      });
    }
  }
  if (!items.length) return null;
  return {
    items,
    ...(data.selectable === true ? { selectable: true as const } : {}),
  };
}
