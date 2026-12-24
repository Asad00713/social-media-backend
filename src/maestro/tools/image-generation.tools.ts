import { z } from 'zod';
import type { AgentToolDefinition } from '../maestro.types';
import type { ToolPolicy } from './tool-policy';
import type { ImageGenerationService } from '../../ai/image-generation/image-generation.service';
import {
  IMAGE_ASPECTS,
  IMAGE_QUALITIES,
  MAX_PROMPT_CHARS,
  MAX_REFERENCE_IMAGES,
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
  images: Pick<ImageGenerationService, 'generate'>;
}

/** What generate_image returns; the chat draws it, and it is stored for reload. */
export type GeneratedImageToolResult =
  | {
      kind: 'generated_image';
      ok: true;
      image: {
        url: string;
        width: number;
        height: number;
        libraryItemId: string;
        model: string;
        aspect: ImageAspect;
      };
      prompt: string;
      /** A logo was asked for, but the brand kit has none. */
      logoMissing?: true;
    }
  | { kind: 'generated_image'; ok: false; message: string; prompt: string };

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

export function createImageGenerationTools(
  deps: ImageGenerationToolDeps,
): AgentToolDefinition[] {
  return [
    {
      name: 'generate_image',
      description:
        'Create a NEW picture with AI (one image per call) and save it to the ' +
        'workspace Library. Use it when the user wants an image made, drawn or designed — not for stock photos (search_media) or for their own saved files (search_library).\n\n' +
        "Pass the user's request AS THEY SAID IT in `prompt` — do NOT rewrite, " +
        'expand or embellish it, and do not add style, lighting or camera words of ' +
        'your own: the server already turns a short request into a detailed one. ' +
        'Only fill in what the conversation makes clear but the message leaves out ' +
        '(e.g. "make it for our Eid sale" after they gave the discount earlier).\n\n' +
        'The image is drawn in the chat by the app — never paste its URL or markdown. ' +
        'Afterwards, offer to use it in a post: compose_post with media ' +
        '[{ libraryItemId }].\n\n' +
        "style 'branded' makes a finished post graphic: the overlayText lines are " +
        'printed on it exactly as given, in the brand colours, with the brand logo ' +
        'when includeLogo is true. Use it only after the user chose a branded ' +
        'graphic and confirmed its text (see the system prompt).',
      inputSchema: {
        prompt: z
          .string()
          .min(1)
          .max(MAX_PROMPT_CHARS)
          .describe("The user's own words for the image, unedited."),
        purpose: z
          .string()
          .max(100)
          .optional()
          .describe(
            'What it is for, when known: "Instagram post", "story", "YouTube thumbnail", "LinkedIn post".',
          ),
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
      },
      policy: POLICY,
      handler: async (args, ctx): Promise<GeneratedImageToolResult> => {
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
        const purpose = textArg(args.purpose);
        const branded = args.style === 'branded';
        const overlayText = branded ? overlayArg(args.overlayText) : undefined;

        const result = await deps.images.generate({
          workspaceId: ctx.workspaceId,
          userId: ctx.userId,
          prompt,
          ...(purpose ? { purpose } : {}),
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
        });

        if (!result.ok) {
          return {
            kind: 'generated_image',
            ok: false,
            message: result.message,
            prompt,
          };
        }
        // Field by field: nothing the service adds later can leak through.
        const { url, width, height, libraryItemId, model } = result.image;
        return {
          kind: 'generated_image',
          ok: true,
          image: {
            url,
            width,
            height,
            libraryItemId,
            model,
            aspect: result.image.aspect,
          },
          prompt,
          ...(result.logoMissing ? { logoMissing: true as const } : {}),
        };
      },
    },
  ];
}
