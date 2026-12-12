import type { PlatformSkill } from '../skill-types';

/** Facebook Page: short, conversational, one real question. */
export const FACEBOOK_SKILL: PlatformSkill = {
  platform: 'facebook',
  name: 'Facebook',
  noun: 'post',
  fields: 'caption',
  lengthBand: [40, 250],
  foldChars: 80,
  hook: [
    'Make the point in the first 80 characters; "See more" hides the rest.',
  ],
  structure: ['1 to 3 short lines.'],
  hashtags: { min: 0, max: 2, placement: 'end' },
  links:
    'At most one link, with context. Pages are being limited on organic link posts.',
  cta: ['End with a real question people want to answer.'],
  tone: ['Friendly and conversational'],
  avoid: [
    'Engagement bait ("like if", "share if")',
    'All caps',
    'More than one link',
  ],
  examples: ['We tried 3 ways to [X]. One surprised us. Which would you pick?'],
  surfaces: {
    reel: {
      label: 'Reel',
      lengthBand: [40, 125],
      structure: ['One or two lines that support the video.'],
    },
    story: {
      label: 'Story',
      lengthBand: [20, 80],
      structure: ['One short line.'],
    },
  },
};
