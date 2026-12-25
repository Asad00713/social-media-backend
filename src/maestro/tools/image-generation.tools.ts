import { z } from 'zod';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import { isLongTaskRunning, isTaskOpen } from '../services/plan-continuation';
import type { ToolPolicy } from './tool-policy';
import type {
  BatchImageItem,
  BatchItemStatus,
  GeneratedImage,
  ImageGenerationService,
} from '../../ai/image-generation/image-generation.service';
import {
  IMAGE_ASPECTS,
  IMAGE_QUALITIES,
  MAX_PROMPT_CHARS,
  MAX_REFERENCE_IMAGES,
  MAX_BATCH_IMAGES,
  IMAGE_STYLES,
  OVERLAY_LIMITS,
  type ImageAspect,
  type ImageQuality,
  type OverlayText,
} from '../../ai/image-generation/image-generation.constants';

/**
 * generate_image: Maestro makes a picture.
 *
 * The model passes the person's OWN words; the server's hidden pipeline
 * (ImagePromptEnhancer) writes the real FLUX.2 prompt. That enhanced prompt
 * is never in this tool's result, so it never reaches the model, the chat,
 * the message metadata or the logs.
 *
 * R1: it only adds an item to the workspace Library (reversible, like
 * library_import), so no card. Credits are charged by the service.
 */

export interface ImageGenerationToolDeps {
  images: Pick<ImageGenerationService, 'generate' | 'generateBatch'>;
}

/** A made picture as a tool result carries it. */
export interface GeneratedImageView {
  url: string;
  width: number;
  height: number;
  libraryItemId: string;
  model: string;
  aspect: ImageAspect;
}

/** What generate_image returns; the chat draws it, and it is stored for reload. */
export type GeneratedImageToolResult =
  | {
      kind: 'generated_image';
      ok: true;
      image: GeneratedImageView;
      prompt: string;
      /** A logo was asked for, but the brand kit has none. */
      logoMissing?: true;
      /** A checkpoint: the chat offers "Use this" on the picture. */
      selectable?: true;
      /** At a checkpoint: what the model does now (PICK_INSTRUCTION). */
      instruction?: string;
    }
  | { kind: 'generated_image'; ok: false; message: string; prompt: string }
  /** Turned away before generating (ONE_PICTURE_REFUSAL); nothing spent. */
  | { ok: false; refused: true; message: string };

/** One image of a `tool_progress` snapshot. `index` is 0-based. */
export interface ImageProgressItem {
  index: number;
  prompt: string;
  status: 'queued' | 'generating' | 'done' | 'failed';
  image?: GeneratedImageView;
  message?: string;
}

/** One image of generate_images' result. `index` is 0-based. */
export interface GeneratedImagesItem {
  index: number;
  prompt: string;
  ok: boolean;
  image?: GeneratedImageView;
  message?: string;
  logoMissing?: true;
}

/** What generate_images returns; stored for reload. */
export type GeneratedImagesToolResult =
  | {
      kind: 'generated_images';
      ok: true;
      items: GeneratedImagesItem[];
      /** A checkpoint: the chat offers "Use this" on each picture. */
      selectable?: true;
      /** At a checkpoint: what the model does now (PICK_INSTRUCTION). */
      instruction?: string;
    }
  | {
      kind: 'generated_images';
      ok: false;
      message: string;
      items: [];
    }
  /** Turned away before generating (ONE_PICTURE_REFUSAL); nothing spent. */
  | { ok: false; refused: true; message: string };

const POLICY: ToolPolicy = { access: 'posts:draft', risk: 'R1' };

function textArg(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** The overlay lines as given (the service trims and checks the caps). */
function overlayArg(value: unknown): OverlayText | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  const headline = typeof v.headline === 'string' ? v.headline : '';
  if (!headline.trim()) return undefined;
  return {
    headline,
    ...(typeof v.subline === 'string' && v.subline.trim()
      ? { subline: v.subline }
      : {}),
    ...(typeof v.cta === 'string' && v.cta.trim() ? { cta: v.cta } : {}),
  };
}

/** One image's settings: generate_image's input, and each generate_images item. */
const IMAGE_ITEM_SHAPE = {
  prompt: z
    .string()
    .min(1)
    .max(MAX_PROMPT_CHARS)
    .describe("The user's own words for the image, unedited."),
  aspect: z
    .enum(IMAGE_ASPECTS)
    .optional()
    .describe(
      'Shape. Pick from the platform: Instagram feed portrait; story/reel/TikTok story; YouTube, LinkedIn, X landscape; otherwise square. Omit when nothing implies one.',
    ),
  quality: z
    .enum(IMAGE_QUALITIES)
    .optional()
    .describe(
      "Default 'auto' (the server picks). 'high' only when the user asks for the best quality or detail; 'standard' when they ask for fast or cheap.",
    ),
  referenceImages: z
    .array(z.string().url().max(2048))
    .max(MAX_REFERENCE_IMAGES)
    .optional()
    .describe(
      'Up to 4 https URLs of pictures to work from: attachments in this chat or Library items. Mention them in the prompt as the user did ("put my product in a beach scene").',
    ),
  exactPrompt: z
    .boolean()
    .optional()
    .describe(
      'True ONLY when the user insists their exact wording be used as the prompt, unchanged.',
    ),
  style: z
    .enum(IMAGE_STYLES)
    .optional()
    .describe(
      "'simple' (default): a picture. 'branded': a professional post graphic with text on it.",
    ),
  overlayText: z
    .object({
      headline: z.string().min(1).max(OVERLAY_LIMITS.headline),
      subline: z.string().max(OVERLAY_LIMITS.subline).optional(),
      cta: z.string().max(OVERLAY_LIMITS.cta).optional(),
    })
    .optional()
    .describe(
      'Branded only: the exact text to print, as the user confirmed it. headline (short), optional subline (offer/details), optional cta (button text).',
    ),
  includeLogo: z
    .boolean()
    .optional()
    .describe('Branded only: put the brand kit logo on it.'),
};

const SELECTABLE = z
  .boolean()
  .optional()
  .describe(
    'True at a CHECKPOINT, when the user should choose the picture before you go on — ALWAYS for a picture that will go in a post (e.g. "make me an Instagram post"): the chat shows a "Use this" button on each picture, and their pick comes back as their next message. Then end your turn and wait; never pick for them, and never compose the post before they pick. Omit when they just asked for a picture.',
  );

/** True when the model asked for a pickable result. */
function selectableArg(args: Record<string, unknown>): boolean {
  return args.selectable === true;
}

/**
 * Carried by a pickable result: what the model does now. Said in the result
 * because that is where a small model reads it at the moment it matters (a
 * confirm card works the same way): live, Haiku ended checkpoints with
 * "Does this work, or shall I try another?" and left the plan unblocked.
 */
export const PICK_INSTRUCTION =
  'The user picks now: the chat shows a "Use this" button on each picture. If a plan is running, call update_plan with the pick step blocked (note "Waiting for your pick"). Then end your turn with one short line. Do not ask a question, do not describe the pictures, and add no __FOLLOWUPS__ line.';

/** Why generate_image is turned away while a long task runs. */
export const ONE_PICTURE_REFUSAL =
  "Not made, nothing spent: a task in your plan is still open, and a picture for it is 2-3 options the user picks from. Call generate_images now with 2-3 items (the same prompt is fine: each comes out different) and selectable: true. Only if this picture is NOT for that task (the user moved on to something else), or the user's own words asked for exactly one picture, call generate_image again with standalone: true.";

/**
 * The fields a pickable result adds. Pickable when the model asked, and
 * always while a long task runs: a picture made for a post is the user's
 * choice (live, Haiku made one picture and posted it unseen).
 */
function pickFields(args: Record<string, unknown>, ctx: ToolContext) {
  return selectableArg(args) || isLongTaskRunning(ctx.turn)
    ? { selectable: true as const, instruction: PICK_INSTRUCTION }
    : {};
}

const PURPOSE = z
  .string()
  .max(100)
  .optional()
  .describe(
    'What it is for, when known: "Instagram post", "story", "YouTube thumbnail", "LinkedIn post".',
  );

/** One image's settings from the model's arguments, defaults applied. */
function itemFromArgs(args: Record<string, unknown>): BatchImageItem {
  const prompt = textArg(args.prompt);
  const aspect = (IMAGE_ASPECTS as readonly string[]).includes(
    args.aspect as string,
  )
    ? (args.aspect as ImageAspect)
    : undefined;
  const quality = (IMAGE_QUALITIES as readonly string[]).includes(
    args.quality as string,
  )
    ? (args.quality as ImageQuality)
    : 'auto';
  const referenceImageUrls = Array.isArray(args.referenceImages)
    ? args.referenceImages
        .filter((u): u is string => typeof u === 'string')
        .map((u) => u.trim())
        .filter(Boolean)
    : [];
  const branded = args.style === 'branded';
  const overlayText = branded ? overlayArg(args.overlayText) : undefined;
  return {
    prompt,
    ...(aspect ? { aspect } : {}),
    quality,
    ...(referenceImageUrls.length ? { referenceImageUrls } : {}),
    exactPrompt: args.exactPrompt === true,
    ...(branded
      ? {
          style: 'branded' as const,
          ...(overlayText ? { overlayText } : {}),
          includeLogo: args.includeLogo === true,
        }
      : {}),
  };
}

/** The picture fields a result may carry, field by field: nothing else leaks. */
function pictureOf(image: GeneratedImage): GeneratedImageView {
  const { url, width, height, libraryItemId, model, aspect } = image;
  return { url, width, height, libraryItemId, model, aspect };
}

export function createImageGenerationTools(
  deps: ImageGenerationToolDeps,
): AgentToolDefinition[] {
  return [
    {
      name: 'generate_image',
      description:
        'Create a NEW picture with AI (one image per call) and save it to the ' +
        'workspace Library. Use it when the user wants an image made, drawn or designed — not for stock photos (search_media) or for their own saved files (search_library).\n\n' +
        'For a POST (a plan is running), do not use this: use generate_images with 2-3 items and selectable: true so the user picks one — unless they asked for exactly one picture (then this, with standalone: true and selectable: true).\n\n' +
        "Pass the user's request AS THEY SAID IT in `prompt` — do NOT rewrite, " +
        'expand or embellish it, and do not add style, lighting or camera words of ' +
        'your own: the server already turns a short request into a detailed one. ' +
        'Only fill in what the conversation makes clear but the message leaves out ' +
        '(e.g. "make it for our Eid sale" after they gave the discount earlier).\n\n' +
        'The image is drawn in the chat by the app — never paste its URL or markdown. ' +
        'Afterwards, offer to use it in a post: compose_post with media ' +
        '[{ libraryItemId }]. In a long task (a plan is running), do not offer: ' +
        'once the user has picked, write the caption and save the draft yourself.\n\n' +
        "style 'branded' makes a finished post graphic: the overlayText lines are " +
        'printed on it exactly as given, in the brand colours, with the brand logo ' +
        'when includeLogo is true. Use it only after the user chose a branded ' +
        'graphic and confirmed its text (see the system prompt).',
      inputSchema: {
        ...IMAGE_ITEM_SHAPE,
        purpose: PURPOSE,
        selectable: SELECTABLE,
        standalone: z
          .boolean()
          .optional()
          .describe(
            "Only after this tool said a task is still open: true when this picture is NOT for that task (the user moved on, e.g. 'now make an image of a cat'), or the user's own words asked for exactly one picture.",
          ),
      },
      policy: POLICY,
      handler: async (args, ctx): Promise<GeneratedImageToolResult> => {
        const item = itemFromArgs(args);
        const prompt = item.prompt;
        // While a task is open, a picture for it is 2-3 options the user
        // picks from. One picture is right when it is not for that task, or
        // they asked for exactly one: the model says so with `standalone`.
        // Turned away before anything is spent (live, Haiku made one
        // picture and posted it unseen).
        if (isTaskOpen(ctx.turn) && args.standalone !== true) {
          // No `kind`: nothing for the chat to draw, and not stored.
          return { ok: false, refused: true, message: ONE_PICTURE_REFUSAL };
        }
        const purpose = textArg(args.purpose);
        const result = await deps.images.generate({
          workspaceId: ctx.workspaceId,
          userId: ctx.userId,
          ...item,
          ...(purpose ? { purpose } : {}),
        });

        if (!result.ok) {
          return {
            kind: 'generated_image',
            ok: false,
            message: result.message,
            prompt,
          };
        }
        return {
          kind: 'generated_image',
          ok: true,
          image: pictureOf(result.image),
          prompt,
          ...(result.logoMissing ? { logoMissing: true as const } : {}),
          ...pickFields(args, ctx),
        };
      },
    },

    {
      name: 'generate_images',
      description:
        `Create ${MAX_BATCH_IMAGES} or fewer NEW pictures in one go (2 or more; ` +
        'for one image use generate_image) and save each to the workspace Library. ' +
        'One item per image, each with its own prompt and settings: "3 cover photos: ' +
        'a lioness, a husky, a summit" is three items with three prompts; "4 ' +
        'variations of X" is four items with the SAME prompt (the server makes each ' +
        'take different).\n\n' +
        "Same rules as generate_image: each prompt is the user's own words, unedited; " +
        'never paste URLs (the chat shows a live grid). The whole batch must fit the ' +
        "user's credits or nothing runs; if ok is false, relay the message.",
      inputSchema: {
        items: z
          .array(z.object(IMAGE_ITEM_SHAPE))
          .min(1)
          .max(MAX_BATCH_IMAGES)
          .describe('One entry per image, in the order the user listed them.'),
        purpose: PURPOSE,
        selectable: SELECTABLE,
      },
      policy: POLICY,
      handler: async (args, ctx): Promise<GeneratedImagesToolResult> => {
        const items = Array.isArray(args.items)
          ? args.items
              .filter(
                (i): i is Record<string, unknown> =>
                  Boolean(i) && typeof i === 'object',
              )
              .map(itemFromArgs)
          : [];
        // One option is no choice (live, Haiku passed a single item here).
        if (isTaskOpen(ctx.turn) && items.length === 1) {
          return { ok: false, refused: true, message: ONE_PICTURE_REFUSAL };
        }
        const purpose = textArg(args.purpose);
        const result = await deps.images.generateBatch(
          {
            workspaceId: ctx.workspaceId,
            userId: ctx.userId,
            ...(purpose ? { purpose } : {}),
            items,
          },
          // Live grid: a full snapshot on every status change. Absent on
          // the approval path and the bridges, where nothing is drawn.
          (snapshot) =>
            ctx.emitProgress?.({
              tool: 'generate_images',
              items: snapshot.map(progressItemOf),
            }),
        );
        if (!result.ok) {
          return {
            kind: 'generated_images',
            ok: false,
            message: result.message,
            items: [],
          };
        }
        return {
          kind: 'generated_images',
          ok: true,
          items: result.items.map((item) => ({
            index: item.index,
            prompt: item.prompt,
            ok: item.ok,
            ...(item.image ? { image: pictureOf(item.image) } : {}),
            ...(item.message ? { message: item.message } : {}),
            ...(item.logoMissing ? { logoMissing: true as const } : {}),
          })),
          ...pickFields(args, ctx),
        };
      },
    },
  ];
}

/** One item of a progress snapshot, field by field. */
function progressItemOf(item: BatchItemStatus): ImageProgressItem {
  return {
    index: item.index,
    prompt: item.prompt,
    status: item.status,
    ...(item.image ? { image: pictureOf(item.image) } : {}),
    ...(item.message ? { message: item.message } : {}),
  };
}
