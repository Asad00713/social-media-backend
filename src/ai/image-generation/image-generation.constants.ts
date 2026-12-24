/**
 * The fixed facts of image generation: the two FLUX.2 models on Cloudflare
 * Workers AI, the four output sizes, and what each run costs in credits.
 *
 * The frontend keeps the same size table; change both together.
 */

/** Our short names for the two models. The pipeline picks between them. */
export const IMAGE_MODEL_KEYS = ['klein', 'dev'] as const;
export type ImageModelKey = (typeof IMAGE_MODEL_KEYS)[number];

/** What a result names its model as (the Workers AI id without its prefix). */
export type ImageModelName = 'flux-2-klein-9b' | 'flux-2-dev';

interface ImageModelSpec {
  /** The Workers AI model id. */
  id: string;
  name: ImageModelName;
  /**
   * Inference steps to send, or null when the model does not take them.
   * klein is distilled: Workers AI fixes it at 4 steps ("the steps parameter
   * is fixed at 4 and cannot be adjusted", klein launch changelog).
   */
  steps: number | null;
}

/**
 * - klein 9B: fast and cheap — the default for most social images. Takes up
 *   to 4 reference images, like dev (klein-9b launch changelog, 2026-01-28),
 *   so a reference does NOT force dev.
 * - dev: text inside the image, complex multi-subject scenes, photoreal
 *   detail, reference-image edits. Priced per step, so the step count is ours:
 *   28 is the usual FLUX quality/speed point.
 */
export const IMAGE_MODELS: Record<ImageModelKey, ImageModelSpec> = {
  klein: {
    id: '@cf/black-forest-labs/flux-2-klein-9b',
    name: 'flux-2-klein-9b',
    steps: null,
  },
  dev: {
    id: '@cf/black-forest-labs/flux-2-dev',
    name: 'flux-2-dev',
    steps: 28,
  },
};

export const IMAGE_ASPECTS = [
  'square',
  'portrait',
  'landscape',
  'story',
] as const;
export type ImageAspect = (typeof IMAGE_ASPECTS)[number];

/**
 * Output sizes. Every one is at most 1024x1024 worth of pixels, so klein
 * bills only its "first MP" and dev about four 512x512 tiles. Multiples of
 * 16, inside Workers AI's 256–1920 range.
 */
export const IMAGE_SIZES: Record<
  ImageAspect,
  { width: number; height: number }
> = {
  square: { width: 1024, height: 1024 },
  portrait: { width: 896, height: 1120 },
  landscape: { width: 1344, height: 768 },
  story: { width: 768, height: 1344 },
};

export const IMAGE_QUALITIES = ['auto', 'standard', 'high'] as const;
export type ImageQuality = (typeof IMAGE_QUALITIES)[number];

/** FLUX.2 takes input_image_0..3. */
export const MAX_REFERENCE_IMAGES = 4;
/**
 * "All input images must be smaller than 512x512" (Workers AI changelog), so
 * a reference is shrunk to fit inside 511x511.
 */
export const REFERENCE_MAX_EDGE = 511;

/** The longest user prompt we take. */
export const MAX_PROMPT_CHARS = 2000;

/** The AI-usage operations, one per model (`ai_usage_log.operation`). */
export const IMAGE_OPERATIONS: Record<ImageModelKey, string> = {
  klein: 'image_generation_klein',
  dev: 'image_generation_dev',
};

/**
 * Credits per image: a base plus a per-reference-image amount, priced at the
 * same ~$0.000054 per credit as every other operation (ai-token.service.ts).
 * The hidden prompt enhancer (one Haiku 5.5 call, ~$0.001) is in the base.
 *
 * Workers AI pricing (developers.cloudflare.com/workers-ai/platform/pricing):
 *  - klein 9B: $0.015 for the first MP (1024x1024), $0.002 per input image
 *    MP. Every size above is <= 1 MP: $0.015 + $0.001 enhancer = $0.016
 *    -> 300 credits. A reference (<= 511x511, ~0.26 MP) is ~$0.0005 -> 10.
 *  - dev: $0.00041 per OUTPUT 512x512 tile per step and $0.00021 per INPUT
 *    tile per step. At 1024x1024 (4 tiles) and 28 steps: $0.0459 + $0.001
 *    enhancer = $0.047 -> 870 credits. A reference (one input tile) at 28
 *    steps is $0.0059 -> 110.
 */
export const IMAGE_GENERATION_COSTS: Record<
  ImageModelKey,
  { base: number; perReference: number }
> = {
  klein: { base: 300, perReference: 10 },
  dev: { base: 870, perReference: 110 },
};

/** What one image costs, in credits. */
export function imageGenerationCost(
  model: ImageModelKey,
  referenceCount: number,
): number {
  const { base, perReference } = IMAGE_GENERATION_COSTS[model];
  const refs = Math.max(0, Math.min(MAX_REFERENCE_IMAGES, referenceCount));
  return base + perReference * refs;
}
