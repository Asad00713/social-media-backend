import type { PlatformSkill } from '../skill-types';

/** YouTube: a searchable title and a description whose top line summarises. */
export const YOUTUBE_SKILL: PlatformSkill = {
  platform: 'youtube',
  name: 'YouTube',
  noun: 'video title and description',
  fields: 'title+description',
  lengthBand: [300, 1500],
  foldChars: 150,
  hook: [
    'The first 100 to 150 characters summarise the video with its main keyword.',
  ],
  structure: [
    'Then 2 or 3 short detail paragraphs, then any links the instruction gives.',
    'Chapters only from timestamps the instruction gives; never invent them.',
  ],
  title: [
    'Aim for 70 characters or fewer: the main keyword early, a specific promise the video keeps.',
  ],
  hashtags: { min: 2, max: 3, placement: 'end' },
  links: 'Links go in a block after the summary.',
  cta: ['Ask viewers to subscribe or to comment on one specific thing.'],
  tone: ['Clear and specific'],
  avoid: [
    'The characters < and >',
    'Keyword or tag stuffing',
    'Clickbait the video does not deliver',
  ],
  examples: ['Title: How to [result] in [time] (without [pain])'],
  surfaces: {
    short: {
      label: 'Short',
      lengthBand: [40, 200],
      structure: ['One or two sentences.'],
      title: ['A 40 to 60 character hook.'],
      hashtags: { min: 2, max: 3, placement: 'end' },
    },
  },
};
