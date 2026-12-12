import type { PlatformSkill } from '../skill-types';

/** X: the whole post is the hook. */
export const TWITTER_SKILL: PlatformSkill = {
  platform: 'twitter',
  name: 'X (Twitter)',
  noun: 'post',
  fields: 'caption',
  lengthBand: [70, 140],
  hook: ['The whole post is the hook: one idea, front-loaded.'],
  structure: ['One or two short sentences. No thread unless asked.'],
  hashtags: { min: 0, max: 1, placement: 'inline' },
  links:
    'Make the post stand alone. A link cuts reach on free accounts; include one only when the instruction gives it.',
  cta: ['A pointed question, because replies drive reach.'],
  tone: ['Direct and opinionated', 'Conversational, never corporate'],
  avoid: ['Hashtag stuffing', 'Strings of emoji', 'Corporate tone'],
  examples: [
    '[Number] things I learned doing [X] for [time]:',
    'Unpopular take: [claim]. Here is why.',
  ],
};
