import type { PlatformSkill } from '../skill-types';

/** Instagram: the hook lands before "more"; 5 hashtags at most. */
export const INSTAGRAM_SKILL: PlatformSkill = {
  platform: 'instagram',
  name: 'Instagram',
  noun: 'caption',
  fields: 'caption',
  lengthBand: [100, 300],
  foldChars: 125,
  hook: [
    'Put the whole hook in line 1; about 125 characters show before "more".',
  ],
  structure: [
    'Hook, a blank line, then 2 to 4 short paragraphs or a short list.',
    'Emoji only as markers.',
    'Work in 1 or 2 plain search keywords; search reads caption text.',
  ],
  hashtags: { min: 3, max: 5, placement: 'end' },
  links:
    'Links in captions are not clickable: no URLs. Say "link in bio" only when the instruction has a link.',
  cta: ['One of: save this, share it, or a specific question to comment on.'],
  tone: ['Visual and personal'],
  avoid: ['URLs', 'Walls of hashtags', 'Engagement bait ("comment YES")'],
  examples: [
    'Most people get [X] wrong at step 2. Here is the fix 👇 … Save this for your next [task].',
  ],
  surfaces: {
    reel: {
      label: 'Reel',
      lengthBand: [50, 150],
      structure: ['One or two lines: the video carries the message.'],
    },
    carousel: {
      label: 'carousel',
      lengthBand: [300, 1000],
      cta: ['"Swipe →" to pull people through the slides, then save or share.'],
    },
    story: {
      label: 'Story',
      lengthBand: [20, 80],
      structure: ['One short line.'],
    },
  },
};
