import type { PlatformSkill } from '../skill-types';

/** Mastodon: discovery is by hashtag; CamelCase tags for screen readers. */
export const MASTODON_SKILL: PlatformSkill = {
  platform: 'mastodon',
  name: 'Mastodon',
  noun: 'post',
  fields: 'caption',
  lengthBand: [100, 400],
  hook: ['Open with the point, plainly.'],
  structure: ['Short paragraphs. Links and hashtags at the end.'],
  hashtags: { min: 1, max: 5, placement: 'end', camelCase: true },
  links: 'Put links at the end.',
  cta: ['A question, or none.'],
  tone: ['Plain, thoughtful, not promotional'],
  avoid: ['Engagement bait', 'Walls of tags'],
  examples: [
    '[What happened], [why it matters]. [link] #SmallBusiness #OpenSource',
  ],
};
