import type {
  AccountKind,
  AiPlatform,
  CaptionSurface,
  PlatformSkill,
  ResolvedSkill,
} from '../skill-types';
import { BLUESKY_SKILL } from './bluesky';
import { FACEBOOK_SKILL } from './facebook';
import { INSTAGRAM_SKILL } from './instagram';
import { LINKEDIN_SKILL } from './linkedin';
import { MASTODON_SKILL } from './mastodon';
import { PINTEREST_SKILL } from './pinterest';
import { THREADS_SKILL } from './threads';
import { TIKTOK_SKILL } from './tiktok';
import { TWITTER_SKILL } from './twitter';
import { YOUTUBE_SKILL } from './youtube';

export const PLATFORM_SKILLS: Record<AiPlatform, PlatformSkill> = {
  twitter: TWITTER_SKILL,
  linkedin: LINKEDIN_SKILL,
  facebook: FACEBOOK_SKILL,
  instagram: INSTAGRAM_SKILL,
  threads: THREADS_SKILL,
  pinterest: PINTEREST_SKILL,
  youtube: YOUTUBE_SKILL,
  tiktok: TIKTOK_SKILL,
  bluesky: BLUESKY_SKILL,
  mastodon: MASTODON_SKILL,
};

/**
 * The platform's skill with its surface override, then its account-kind
 * override, laid over the base rules. A surface the platform has no override
 * for (an Instagram "pin") is the base rules.
 */
export function skillFor(
  platform: AiPlatform,
  surface?: CaptionSurface,
  accountKind?: AccountKind,
): ResolvedSkill {
  const { surfaces, accountKinds, ...base }: PlatformSkill =
    PLATFORM_SKILLS[platform];
  const surfaceOver = surface ? surfaces?.[surface] : undefined;
  const kindOver = accountKind ? accountKinds?.[accountKind] : undefined;
  const { label, ...surfaceRules } = surfaceOver ?? { label: undefined };
  return {
    ...base,
    ...surfaceRules,
    ...kindOver,
    surfaceLabel: label,
  };
}
