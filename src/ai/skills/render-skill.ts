/**
 * A platform's skill as one compact system-prompt block (~250-400 tokens):
 * the hard limits first, stated as limits, then the soft norms.
 */

import type { HashtagsMode } from '../../brand-voice/brand-voice.types';
import { effectiveCap, limitsFor } from './platform-limits';
import { skillFor } from './platforms';
import { hashtagRule } from './precedence';
import type { AccountKind, AiPlatform, CaptionSurface } from './skill-types';

export interface RenderSkillOptions {
  /** The channel's own body limit, when the client knows it. */
  maxChars?: number;
  /** The brand voice's hashtag choice, resolved against the cap. */
  voiceHashtags?: HashtagsMode | null;
}

/**
 * The cap the model is TOLD: about 90% of the real one, because models count
 * characters badly. The post-check enforces the real one.
 */
const STATED_CAP_SHARE = 0.9;

function list(items: readonly string[]): string {
  return items.join(' ');
}

export function renderSkill(
  platform: AiPlatform,
  surface?: CaptionSurface,
  accountKind?: AccountKind,
  options: RenderSkillOptions = {},
): string {
  const skill = skillFor(platform, surface, accountKind);
  const limits = limitsFor(platform, surface);
  const cap = effectiveCap(platform, surface, options.maxChars);
  const stated = Math.floor(cap * STATED_CAP_SHARE);
  const field = skill.fields === 'caption' ? 'Text' : 'Description';
  const heading = [skill.name, skill.surfaceLabel, skill.noun]
    .filter(Boolean)
    .join(' ');

  const hard = [
    `- ${field}: at most ${stated} characters. The platform's limit is ${cap}, counted the way ${skill.name} counts; leave room.`,
    limits.title ? `- Title: at most ${limits.title} characters.` : '',
    `- ${hashtagRule(platform, surface, options.voiceHashtags)}`,
    limits.links !== undefined ? `- Links: at most ${limits.links}.` : '',
    limits.forbiddenChars?.length
      ? `- Never use the characters ${limits.forbiddenChars.join(' or ')}, in any field.`
      : '',
  ];

  const [low, high] = skill.lengthBand;
  const soft = [
    `- Length: aim for ${low} to ${Math.min(high, stated)} characters.`,
    skill.foldChars
      ? `- Fold: only about the first ${skill.foldChars} characters show before the text is cut, so the hook must land there.`
      : '',
    `- Hook: ${list(skill.hook)}`,
    `- Structure: ${list(skill.structure)}`,
    skill.title ? `- Title: ${list(skill.title)}` : '',
    `- Links: ${skill.links}`,
    `- Call to action: ${list(skill.cta)}`,
    `- Tone: ${skill.tone.join('; ')}.`,
    `- Avoid: ${skill.avoid.join('; ')}.`,
    skill.examples.length
      ? `- A shape to adapt, never to copy: ${skill.examples.map((e) => `"${e}"`).join(' or ')}`
      : '',
  ];

  return [
    `## ${heading}`,
    'Hard limits, which nothing overrides:',
    ...hard,
    `What works best on ${skill.name} (follow unless the instruction or the brand voice says otherwise):`,
    ...soft,
  ]
    .filter(Boolean)
    .join('\n');
}
