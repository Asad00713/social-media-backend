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
    };
  }
  return {
    prompt,
    ok: false,
    message: str(data.message) || 'The image could not be made.',
  };
}
