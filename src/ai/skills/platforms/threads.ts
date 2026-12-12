import type { PlatformSkill } from '../skill-types';

/** Threads: casual conversation; one topic tag at most. */
export const THREADS_SKILL: PlatformSkill = {
  platform: 'threads',
  name: 'Threads',
  noun: 'post',
  fields: 'caption',
  lengthBand: [100, 300],
  hook: ['Open like you are starting a conversation.'],
  structure: ['1 to 3 short paragraphs.'],
  hashtags: { min: 0, max: 1, placement: 'end' },
  links: 'One link is fine; never more than 5.',
  cta: ['Invite replies: the feed ranks conversation.'],
  tone: ['Casual and human'],
  avoid: ['Blocks of hashtags', 'Polished brand-speak'],
  examples: ['Honest question for [audience]: [question]? I will go first: …'],
};
