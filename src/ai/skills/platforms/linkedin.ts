import type { PlatformSkill } from '../skill-types';

/** LinkedIn: the first two lines must stand alone above the fold. */
export const LINKEDIN_SKILL: PlatformSkill = {
  platform: 'linkedin',
  name: 'LinkedIn',
  noun: 'post',
  fields: 'caption',
  lengthBand: [600, 1300],
  foldChars: 140,
  hook: [
    'Lines 1 and 2 must stand alone: a specific claim, result or tension.',
  ],
  structure: [
    'Paragraphs of 1 or 2 sentences with white space between them.',
    'An optional short numbered list.',
    'At most 3 emoji.',
  ],
  hashtags: { min: 0, max: 3, placement: 'end' },
  links: 'An in-body link cuts reach. If a link is given, put it near the end.',
  cta: [
    'A question that invites people with experience to answer, not "Agree?".',
  ],
  tone: ['Credible and specific', 'Helpful, not salesy'],
  avoid: [
    'One-word lines ("broetry")',
    '"Humbled to announce" and similar openers',
    'Tagging lists of people',
  ],
  examples: [
    'I [did X] last year. The best predictor was not [obvious thing]. / [story] / [3 lessons] / What is yours?',
  ],
  accountKinds: {
    person: {
      lengthBand: [800, 1600],
      tone: [
        'First person, from a specific experience, ending in a lesson',
        'Credible and specific, not salesy',
      ],
    },
    organization: {
      lengthBand: [150, 600],
      tone: ['Speak as "we", the company', 'Credible and useful, never salesy'],
    },
  },
};
