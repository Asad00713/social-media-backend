import { z } from 'zod';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { AgentToolDefinition, ToolContext } from '../maestro.types';
import type { ToolPolicy } from './tool-policy';
import {
  BRAND_TONES,
  BRAND_VOICE_LIMITS,
  EMOJI_LEVELS,
  HASHTAGS_MODES,
  TWEAK_PLATFORMS,
  type BrandTone,
  type BrandVoice,
  type BrandVoicePatch,
  type ChannelTweaks,
} from '../../brand-voice/brand-voice.types';
import { UpdateBrandVoiceDto } from '../../brand-voice/dto/brand-voice.dto';
import {
  BRAND_COLORS_MAX,
  UpdateBrandKitDto,
  type BrandKitDto,
} from '../../brand-kit/dto/brand-kit.dto';
import type { CallerRole } from '../../workspace-members/caller-role';

/**
 * The workspace brand: its VOICE (how captions should sound — Settings →
 * Brand voice) and its KIT (the photo editor's colours and watermark logo).
 *
 * One tool with an `action` switch, governed per action (function-form
 * policy): reading the voice is what the Settings page needs
 * (`settings:view`), reading the kit what the photo editor needs
 * (`posts:view`); every change is `brand:manage` and R2 — a brand change
 * reshapes every caption the AI writes afterwards, for the whole team.
 *
 * ## Merge, never replace
 *
 * Both REST writes replace what they are sent: PATCH brand-voice replaces the
 * whole `channelTweaks` map and any list it is given, PUT brand-kit replaces
 * `colors` whole. A model asked to "add a LinkedIn tweak" would wipe the other
 * platforms' lines if it sent only the new one. So the handler reads the
 * CURRENT state after the user approved, merges the requested change over it,
 * and writes the merged result. The voice save carries the version it just
 * read, so a concurrent edit in Settings is a VERSION_CONFLICT, not a silent
 * overwrite.
 *
 * Team adjust presets on the kit are not offered: they are slider values the
 * photo editor builds visually, not something to type in chat.
 */

export interface BrandToolDeps {
  voice: {
    get(workspaceId: string): Promise<BrandVoice>;
    update(workspaceId: string, patch: BrandVoicePatch): Promise<BrandVoice>;
    revert(workspaceId: string, version: number): Promise<BrandVoice>;
  };
  kit: {
    get(workspaceId: string, role: CallerRole): Promise<BrandKitDto>;
    update(
      workspaceId: string,
      userId: string,
      role: CallerRole,
      dto: UpdateBrandKitDto,
    ): Promise<BrandKitDto>;
  };
}

export const BRAND_ACTIONS = [
  'get_voice',
  'get_kit',
  'update_voice',
  'update_kit',
  'revert_voice',
] as const;
export type BrandAction = (typeof BRAND_ACTIONS)[number];

const HEX = /^#[0-9a-fA-F]{6}$/;

/** Policy per action. Exported for the spec. */
export function brandPolicy(args: Record<string, unknown>): ToolPolicy {
  const action = args.action as BrandAction;
  switch (action) {
    case 'get_voice':
      return { access: 'settings:view', risk: 'R0' };
    case 'get_kit':
      // brand:kit is defined in plan-features.ts but the REST route does not
      // enforce it today; Maestro enforces it here.
      return {
        access: 'posts:view',
        risk: 'R0',
        features: [{ plan: 'brand:kit' }],
      };
    case 'update_voice':
      return {
        access: 'brand:manage',
        risk: 'R2',
        confirm: (a) => ({
          summary: describeVoiceChange(a),
          yesLabel: 'Yes, update brand voice',
        }),
      };
    case 'revert_voice':
      return {
        access: 'brand:manage',
        risk: 'R2',
        confirm: () => ({
          summary:
            'Undo the last change to the brand voice, putting back what it said before.',
          yesLabel: 'Yes, undo it',
        }),
      };
    case 'update_kit':
      return {
        access: 'brand:manage',
        risk: 'R2',
        features: [{ plan: 'brand:kit' }],
        confirm: (a) => ({
          summary: describeKitChange(a),
          yesLabel: 'Yes, update brand kit',
        }),
      };
    default:
      // An unknown action is refused by the handler; hold it to the strictest
      // right meanwhile so it never runs as a read.
      return { access: 'brand:manage', risk: 'R2' };
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : [];
}

function tweaksArg(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

/** The confirm card's text for a voice change — built from the args only. */
export function describeVoiceChange(a: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(a.tone)) {
    const tone = strings(a.tone);
    parts.push(tone.length ? `tone: ${tone.join(', ')}` : 'clear the tone');
  }
  if (a.description === null) parts.push('clear the description');
  else if (typeof a.description === 'string') {
    parts.push(`description: "${a.description}"`);
  }
  if (Array.isArray(a.wordsUse)) {
    parts.push(`words to use: ${strings(a.wordsUse).join(', ') || 'none'}`);
  }
  const addUse = strings(a.addWordsUse);
  if (addUse.length) parts.push(`add words to use: ${addUse.join(', ')}`);
  const removeUse = strings(a.removeWordsUse);
  if (removeUse.length) {
    parts.push(`stop using: ${removeUse.join(', ')}`);
  }
  if (Array.isArray(a.wordsAvoid)) {
    parts.push(`words to avoid: ${strings(a.wordsAvoid).join(', ') || 'none'}`);
  }
  const addAvoid = strings(a.addWordsAvoid);
  if (addAvoid.length) parts.push(`avoid: ${addAvoid.join(', ')}`);
  const removeAvoid = strings(a.removeWordsAvoid);
  if (removeAvoid.length) {
    parts.push(`no longer avoid: ${removeAvoid.join(', ')}`);
  }
  if (a.emojiLevel === null) parts.push('emoji: not set');
  else if (typeof a.emojiLevel === 'string') {
    parts.push(`emoji: ${a.emojiLevel}`);
  }
  if (a.hashtagsMode === null) parts.push('hashtags: not set');
  else if (typeof a.hashtagsMode === 'string') {
    parts.push(`hashtags: ${a.hashtagsMode}`);
  }
  for (const [platform, line] of Object.entries(tweaksArg(a.channelTweaks))) {
    parts.push(
      line.trim()
        ? `${platform} note: "${line.trim()}"`
        : `remove the ${platform} note`,
    );
  }
  return parts.length
    ? `Change the workspace brand voice (used by every AI caption) — ${parts.join('; ')}. Everything else stays as it is.`
    : 'Change the workspace brand voice.';
}

/** The confirm card's text for a kit change. */
export function describeKitChange(a: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(a.colors)) {
    parts.push(
      `colours: ${strings(a.colors).join(', ') || 'none'} (replaces the current set)`,
    );
  }
  const add = strings(a.addColors);
  if (add.length) parts.push(`add colours: ${add.join(', ')}`);
  const remove = strings(a.removeColors);
  if (remove.length) parts.push(`remove colours: ${remove.join(', ')}`);
  if (a.logoMediaId === null) parts.push('remove the logo');
  else if (typeof a.logoMediaId === 'string') {
    parts.push(`set the logo to library item ${a.logoMediaId}`);
  }
  return parts.length
    ? `Change the workspace brand kit — ${parts.join('; ')}. Everything else stays as it is.`
    : 'Change the workspace brand kit.';
}

/** Add then remove, case-insensitive, order kept, each once. */
function mergeList(
  current: readonly string[],
  add: readonly string[],
  remove: readonly string[],
): string[] {
  const drop = new Set(remove.map((w) => w.trim().toLowerCase()));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const w of [...current, ...add.map((x) => x.trim())]) {
    const key = w.toLowerCase();
    if (!w || drop.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(w);
  }
  return out;
}

/**
 * The PATCH to send: the requested change merged over `current`, with the
 * version `current` was read at. Exported for the spec.
 */
export function mergeVoicePatch(
  current: BrandVoice,
  a: Record<string, unknown>,
): BrandVoicePatch {
  const patch: BrandVoicePatch = { version: current.version };

  if (Array.isArray(a.tone)) patch.tone = strings(a.tone) as BrandTone[];
  if (a.description === null || typeof a.description === 'string') {
    patch.description =
      typeof a.description === 'string' && a.description.trim()
        ? a.description.trim()
        : null;
  }

  const addUse = strings(a.addWordsUse);
  const removeUse = strings(a.removeWordsUse);
  if (Array.isArray(a.wordsUse) || addUse.length || removeUse.length) {
    const base = Array.isArray(a.wordsUse)
      ? strings(a.wordsUse)
      : current.wordsUse;
    patch.wordsUse = mergeList(base, addUse, removeUse);
  }

  const addAvoid = strings(a.addWordsAvoid);
  const removeAvoid = strings(a.removeWordsAvoid);
  if (Array.isArray(a.wordsAvoid) || addAvoid.length || removeAvoid.length) {
    const base = Array.isArray(a.wordsAvoid)
      ? strings(a.wordsAvoid)
      : current.wordsAvoid;
    patch.wordsAvoid = mergeList(base, addAvoid, removeAvoid);
  }

  if (a.emojiLevel === null || typeof a.emojiLevel === 'string') {
    patch.emojiLevel = a.emojiLevel as BrandVoicePatch['emojiLevel'];
  }
  if (a.hashtagsMode === null || typeof a.hashtagsMode === 'string') {
    patch.hashtagsMode = a.hashtagsMode as BrandVoicePatch['hashtagsMode'];
  }

  const tweaks = tweaksArg(a.channelTweaks);
  if (Object.keys(tweaks).length) {
    // Per platform over the current map: the REST PATCH replaces the whole
    // map, so sending only the new line would delete every other one. An ''
    // line removes that platform (the service drops empty lines).
    patch.channelTweaks = {
      ...current.channelTweaks,
      ...tweaks,
    } as ChannelTweaks;
  }

  return patch;
}

/** The PUT body: colours merged over the current set; logo as asked. */
export function mergeKitPatch(
  current: BrandKitDto,
  a: Record<string, unknown>,
): UpdateBrandKitDto {
  const dto: UpdateBrandKitDto = {};
  const add = strings(a.addColors);
  const remove = strings(a.removeColors);
  if (Array.isArray(a.colors) || add.length || remove.length) {
    const base = Array.isArray(a.colors) ? strings(a.colors) : current.colors;
    dto.colors = mergeList(base, add, remove);
  }
  if (a.logoMediaId === null || typeof a.logoMediaId === 'string') {
    dto.logoMediaId = a.logoMediaId as string | null;
  }
  return dto;
}

/** The same class-validator rules the REST route's ValidationPipe applies. */
async function validationErrors<T extends object>(
  cls: new () => T,
  body: object,
): Promise<string[]> {
  const instance = plainToInstance(cls, body);
  const errors = await validate(instance, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  return errors.flatMap((e) => Object.values(e.constraints ?? {}));
}

/** A 409 from the brand voice service, by its `code`. */
function conflictCode(err: unknown): string | null {
  const response = (err as { getResponse?: () => unknown })?.getResponse?.();
  const code = (response as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : null;
}

function voiceView(v: BrandVoice) {
  return {
    hasVoice: v.hasVoice,
    tone: v.tone,
    description: v.description,
    wordsUse: v.wordsUse,
    wordsAvoid: v.wordsAvoid,
    emojiLevel: v.emojiLevel ?? 'not set',
    hashtagsMode: v.hashtagsMode ?? 'not set',
    channelTweaks: v.channelTweaks,
    version: v.version,
  };
}

function kitView(k: BrandKitDto) {
  return {
    colors: k.colors,
    logo: k.logo
      ? { mediaId: k.logo.mediaId, name: k.logo.name, url: k.logo.url }
      : null,
    presets: k.adjustPresets.map((p) => p.name),
    canEdit: k.canEdit,
  };
}

export function createBrandTools(deps: BrandToolDeps): AgentToolDefinition[] {
  async function updateVoice(args: Record<string, unknown>, ctx: ToolContext) {
    const current = await deps.voice.get(ctx.workspaceId);
    const patch = mergeVoicePatch(current, args);
    if (Object.keys(patch).length === 1) {
      return {
        updated: false,
        message:
          'Nothing to change was given. Ask the user what to change in the brand voice.',
      };
    }
    const problems = await validationErrors(UpdateBrandVoiceDto, patch);
    if (problems.length) {
      return { updated: false, message: problems.join('; ') };
    }
    try {
      const saved = await deps.voice.update(ctx.workspaceId, patch);
      return {
        updated: true,
        voice: voiceView(saved),
        undo: 'The user can undo this once (brand action revert_voice, or Undo in Settings → Brand voice).',
      };
    } catch (err) {
      if (conflictCode(err) === 'VERSION_CONFLICT') {
        return {
          updated: false,
          message:
            'Someone changed the brand voice at the same moment. Nothing was saved — read it again and ask the user before retrying.',
        };
      }
      throw err;
    }
  }

  async function revertVoice(ctx: ToolContext) {
    const current = await deps.voice.get(ctx.workspaceId);
    try {
      const saved = await deps.voice.revert(ctx.workspaceId, current.version);
      return { reverted: true, voice: voiceView(saved) };
    } catch (err) {
      const code = conflictCode(err);
      if (code === 'NOTHING_TO_UNDO') {
        return {
          reverted: false,
          message:
            'There is nothing to undo: the brand voice was never changed, or the last change was already undone.',
        };
      }
      if (code === 'VERSION_CONFLICT') {
        return {
          reverted: false,
          message:
            'The brand voice changed while undoing. Nothing was reverted — read it again first.',
        };
      }
      throw err;
    }
  }

  async function updateKit(args: Record<string, unknown>, ctx: ToolContext) {
    const current = await deps.kit.get(ctx.workspaceId, ctx.role);
    const dto = mergeKitPatch(current, args);
    if (Object.keys(dto).length === 0) {
      return {
        updated: false,
        message:
          'Nothing to change was given. Ask the user which colours or logo to set.',
      };
    }
    const problems = await validationErrors(UpdateBrandKitDto, dto);
    if (problems.length) {
      return { updated: false, message: problems.join('; ') };
    }
    const saved = await deps.kit.update(
      ctx.workspaceId,
      ctx.userId,
      ctx.role,
      dto,
    );
    return { updated: true, kit: kitView(saved) };
  }

  return [
    {
      name: 'brand',
      description:
        "Read or change the workspace's brand. The brand VOICE is how captions should sound " +
        '(tone, a one-line description, words to use and avoid, emoji and hashtag habits, ' +
        'a per-platform note); every AI caption follows it. The brand KIT is the photo ' +
        "editor's brand colours and watermark logo.\n\n" +
        'Actions: get_voice, get_kit (read); update_voice, update_kit, revert_voice (change). ' +
        'Send ONLY what changes — the rest is kept. Words and colours can be added or removed ' +
        "one by one (addWordsUse, removeColors…); a channelTweaks entry sets one platform's " +
        "note and '' removes it. revert_voice undoes the last voice change once.\n\n" +
        "Every change needs the user's approval on a card before it runs. " +
        'To use a logo, find the image with search_library first and pass its id.',
      inputSchema: {
        action: z.enum(BRAND_ACTIONS),
        tone: z
          .array(z.enum(BRAND_TONES))
          .max(BRAND_VOICE_LIMITS.tones)
          .optional()
          .describe('update_voice: the full tone list (replaces it).'),
        description: z
          .string()
          .max(BRAND_VOICE_LIMITS.description)
          .nullable()
          .optional()
          .describe('update_voice: one sentence; null clears it.'),
        wordsUse: z
          .array(z.string().max(BRAND_VOICE_LIMITS.word))
          .max(BRAND_VOICE_LIMITS.words)
          .optional()
          .describe('update_voice: replace the whole words-to-use list.'),
        addWordsUse: z.array(z.string()).optional(),
        removeWordsUse: z.array(z.string()).optional(),
        wordsAvoid: z
          .array(z.string().max(BRAND_VOICE_LIMITS.word))
          .max(BRAND_VOICE_LIMITS.words)
          .optional()
          .describe('update_voice: replace the whole words-to-avoid list.'),
        addWordsAvoid: z.array(z.string()).optional(),
        removeWordsAvoid: z.array(z.string()).optional(),
        emojiLevel: z.enum(EMOJI_LEVELS).nullable().optional(),
        hashtagsMode: z.enum(HASHTAGS_MODES).nullable().optional(),
        channelTweaks: z
          .record(z.enum(TWEAK_PLATFORMS), z.string())
          .optional()
          .describe(
            "update_voice: per-platform notes to set, merged into the existing ones; '' removes one.",
          ),
        colors: z
          .array(z.string().regex(HEX))
          .max(BRAND_COLORS_MAX)
          .optional()
          .describe(
            'update_kit: the full colour set as #rrggbb (replaces it).',
          ),
        addColors: z.array(z.string().regex(HEX)).optional(),
        removeColors: z.array(z.string()).optional(),
        logoMediaId: z
          .string()
          .nullable()
          .optional()
          .describe(
            'update_kit: a library image id (from search_library); null removes the logo.',
          ),
      },
      policy: brandPolicy,
      handler: async (args, ctx) => {
        switch (args.action as BrandAction) {
          case 'get_voice':
            return { voice: voiceView(await deps.voice.get(ctx.workspaceId)) };
          case 'get_kit':
            return {
              kit: kitView(await deps.kit.get(ctx.workspaceId, ctx.role)),
            };
          case 'update_voice':
            return updateVoice(args, ctx);
          case 'revert_voice':
            return revertVoice(ctx);
          case 'update_kit':
            return updateKit(args, ctx);
          default:
            return {
              message: `Unknown action. Use one of: ${BRAND_ACTIONS.join(', ')}.`,
            };
        }
      },
    },
  ];
}
