/**
 * Which rule wins when two disagree, stated in every prompt and applied in
 * code where it can be: a brand voice that wants "many" hashtags still gets
 * at most 5 on Instagram, because the platform's cap is a hard limit.
 *
 * Order: hard platform limits > the person's explicit ask > brand voice >
 * the platform's soft norms.
 */

import type { HashtagsMode } from '../../brand-voice/brand-voice.types';
import { limitsFor } from './platform-limits';
import { skillFor } from './platforms';
import type { AiPlatform, CaptionSurface } from './skill-types';

export const PRECEDENCE_RULE =
  "When rules conflict, follow this order: 1. the platform's hard limits (length, hashtag count, links, forbidden characters), which nothing overrides; 2. what the instruction explicitly asks for; 3. the brand voice; 4. the platform's usual norms.";

function range(min: number, max: number): string {
  return min === max ? `${max}` : `${min} to ${max}`;
}

/**
 * The hashtag line for this platform, with the brand voice's choice already
 * resolved against the platform's cap.
 */
export function hashtagRule(
  platform: AiPlatform,
  surface?: CaptionSurface,
  voiceMode?: HashtagsMode | null,
): string {
  const cap = limitsFor(platform, surface).hashtags;
  if (cap === 0) {
    return 'Hashtags: no hashtags at all. This is a hard limit, whatever the instruction or the brand voice says.';
  }
  const norm = skillFor(platform, surface).hashtags;
  const where = norm.placement === 'end' ? 'at the end' : 'where they fit';
  const camel = norm.camelCase ? ', written in CamelCase (#SmallBusiness)' : '';
  const ceiling = `Never more than ${cap}: that is a hard limit, even if the instruction or the brand voice asks for more.`;
  switch (voiceMode) {
    case 'none':
      return `Hashtags: none, because the brand voice uses none, unless the instruction asks for them; then at most ${cap}${camel}.`;
    case 'many':
      return `Hashtags: up to ${cap}, ${where}${camel}. ${ceiling}`;
    default:
      return `Hashtags: ${range(norm.min, Math.min(norm.max, cap))}, ${where}${camel}. ${ceiling}`;
  }
}
