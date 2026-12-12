/**
 * The rules every AI writing prompt states. The data, no-invention and
 * plain-text rules are the ones the legacy writing routes use
 * (`prompts/index.ts`), so every route says the same thing in the same words.
 */

export { DATA_RULE, NO_INVENTION, PLAIN_TEXT_RULE } from '../prompts';

/**
 * QA: the post said "our new AI-powered tool" when the brand had a name. The
 * brand-voice block carries the workspace's brand name; this covers a name
 * the instruction or the draft gives.
 */
export const BRAND_NAME_RULE =
  'When the brand voice or the given text names the brand, product or company, use that name where it reads naturally instead of a generic phrase like "our new tool". Never invent a name.';
