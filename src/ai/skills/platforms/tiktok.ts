import type { PlatformSkill } from '../skill-types';

/** TikTok: the caption supports the video and carries a search phrase. */
export const TIKTOK_SKILL: PlatformSkill = {
  platform: 'tiktok',
  name: 'TikTok',
  noun: 'caption',
  fields: 'caption',
  lengthBand: [50, 150],
  hook: ['Hook first, in the words someone would type into search.'],
  structure: ['One or two short lines that support the video.'],
  hashtags: { min: 3, max: 5, placement: 'end' },
  links: 'Links are not clickable: no URLs.',
  cta: ['"Comment [word]" or "follow for part 2".'],
  tone: ['Native and casual; lowercase is fine'],
  avoid: ['#fyp, #viral and other generic tags', 'URLs'],
  examples: ['the [thing] nobody tells you about [topic] 👀'],
  surfaces: {
    photo: {
      label: 'photo post',
      lengthBand: [100, 500],
      structure: ['A few short lines that walk through the photos.'],
    },
  },
};
