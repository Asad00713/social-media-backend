import type { PlatformSkill } from '../skill-types';

/** Pinterest: a search engine; keyword-first titles, no hashtags. */
export const PINTEREST_SKILL: PlatformSkill = {
  platform: 'pinterest',
  name: 'Pinterest',
  noun: 'pin',
  fields: 'title+description',
  lengthBand: [100, 500],
  hook: ['Say what the reader gets, in natural search words.'],
  structure: ['1 to 3 sentences.'],
  title: [
    'Keyword first, headline case, descriptive; the first ~40 characters show.',
  ],
  hashtags: { min: 0, max: 0, placement: 'end' },
  links: 'No links in the text: the destination link has its own field.',
  cta: ['"Save for later" or similar.'],
  tone: ['Helpful and evergreen: no "today" or other dated words'],
  avoid: ['Keyword stuffing', 'Hashtags', 'Dated words'],
  examples: ['Title: Easy 20-Minute Vegan Pasta for Weeknights'],
};
