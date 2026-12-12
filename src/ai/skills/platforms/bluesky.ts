import type { PlatformSkill } from '../skill-types';

/** Bluesky: plain and specific; the community punishes bait. */
export const BLUESKY_SKILL: PlatformSkill = {
  platform: 'bluesky',
  name: 'Bluesky',
  noun: 'post',
  fields: 'caption',
  lengthBand: [100, 250],
  hook: ['Say the specific thing in the first sentence.'],
  structure: ['One or two short paragraphs. Leave room for a URL: it counts.'],
  hashtags: { min: 0, max: 2, placement: 'end' },
  links: 'Links are fine; they get a card.',
  cta: ['A genuine question, or none.'],
  tone: ['Genuine and plain'],
  avoid: ['Engagement bait', 'Growth-hack phrasing'],
  examples: [
    'We shipped [X] today. Short version: [benefit]. Details → [link]',
  ],
};
