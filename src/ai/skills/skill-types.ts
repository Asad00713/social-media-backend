/**
 * The shape of a platform's writing skill: typed data, not a prose blob, so
 * the prompt (render-skill.ts) and the deterministic post-check
 * (post-check.ts) read the same numbers.
 */

export const AI_WRITE_PLATFORMS = [
  'twitter',
  'linkedin',
  'facebook',
  'instagram',
  'threads',
  'pinterest',
  'youtube',
  'tiktok',
  'bluesky',
  'mastodon',
] as const;
/**
 * A platform the AI writes for. Google Business is not one: there is no
 * publisher for it, so nothing the AI wrote for it could be posted.
 */
export type AiPlatform = (typeof AI_WRITE_PLATFORMS)[number];

/** Where the text appears on the platform. Unknown ones fall back to the base rules. */
export const CAPTION_SURFACES = [
  'feed',
  'reel',
  'carousel',
  'story',
  'short',
  'video',
  'photo',
  'pin',
] as const;
export type CaptionSurface = (typeof CAPTION_SURFACES)[number];

export const ACCOUNT_KINDS = ['person', 'organization'] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

export interface HashtagNorm {
  /** The usual range on this platform. `max` never exceeds the hard cap. */
  min: number;
  max: number;
  /** Where they go. */
  placement: 'end' | 'inline';
  /** Mastodon: CamelCase, for screen readers. */
  camelCase?: boolean;
}

/** The soft norms a prompt carries. Every field reads as one line. */
export interface SkillRules {
  /** The length that works best, in the platform's own count. */
  lengthBand: readonly [number, number];
  /** How many characters show before the platform folds the text. */
  foldChars?: number;
  hook: readonly string[];
  structure: readonly string[];
  hashtags: HashtagNorm;
  links: string;
  cta: readonly string[];
  tone: readonly string[];
  avoid: readonly string[];
  /** A pattern, not content: the model is told not to copy it. */
  examples: readonly string[];
}

export interface PlatformSkill extends SkillRules {
  platform: AiPlatform;
  /** As the prompt names it. */
  name: string;
  /** What one post is called ("post", "caption", "video description"). */
  noun: string;
  /** YouTube and Pinterest write a title as well as the text. */
  fields: 'caption' | 'title+description';
  /** How to write the title, for the platforms that have one. */
  title?: readonly string[];
  surfaces?: Partial<Record<CaptionSurface, SurfaceOverride>>;
  accountKinds?: Partial<Record<AccountKind, Partial<SkillRules>>>;
}

export interface SurfaceOverride extends Partial<SkillRules> {
  /** Shown after the platform name: "Instagram Reel". */
  label: string;
  title?: readonly string[];
}

/** A skill with its surface and account-kind overrides applied. */
export interface ResolvedSkill extends SkillRules {
  platform: AiPlatform;
  name: string;
  noun: string;
  fields: 'caption' | 'title+description';
  title?: readonly string[];
  surfaceLabel?: string;
}
