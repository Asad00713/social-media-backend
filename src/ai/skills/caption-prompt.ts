/**
 * The prompts of the multi-channel write route: one generation prompt per
 * channel (its own skill, the shared rules, the brand voice), and the repair
 * prompt for a channel that came back over its limit.
 *
 * As everywhere in the composer's AI: the prompt lives in code, and what the
 * person typed goes into the USER turn inside tags, described as data.
 */

import type { HashtagsMode } from '../../brand-voice/brand-voice.types';
import { withBrandVoice } from '../../brand-voice/lib/with-brand-voice';
import { asData, firstJsonObject } from '../lib/composer-assist';
import type { CaptionBrief } from './improver';
import { PRECEDENCE_RULE } from './precedence';
import { PLATFORM_SKILLS } from './platforms';
import { renderSkill } from './render-skill';
import {
  BRAND_NAME_RULE,
  DATA_RULE,
  NO_INVENTION,
  PLAIN_TEXT_RULE,
} from './rules';
import type { AccountKind, AiPlatform, CaptionSurface } from './skill-types';

export type CaptionFields = 'caption' | 'title+description';

/** The shape YouTube and Pinterest answer in, for structured outputs. */
export const TITLE_DESCRIPTION_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'description'],
  properties: {
    title: { type: 'string' },
    description: { type: 'string' },
  },
};

/** The cap the repair is told: as in the skill, 90% of the real one. */
const REPAIR_SHARE = 0.9;

export interface CaptionPromptInput {
  platform: AiPlatform;
  surface?: CaptionSurface;
  accountKind?: AccountKind;
  maxChars?: number;
  instruction: string;
  draft?: string;
  brief?: CaptionBrief | null;
  /** The brand-voice block for this platform, already built; '' for none. */
  voice?: string;
  voiceHashtags?: HashtagsMode | null;
}

export function captionPrompt(input: CaptionPromptInput): {
  system: string;
  user: string;
  fields: CaptionFields;
} {
  const skill = PLATFORM_SKILLS[input.platform];
  const { fields } = skill;
  const output =
    fields === 'title+description'
      ? 'Reply with one JSON object {"title": "...", "description": "..."} and nothing else. Both values are plain text.'
      : 'Reply with the post text only: no preamble, no quotes, no notes.';
  const system = [
    `You are a social media copywriter. You write one ${skill.name} ${skill.noun} that a person will publish as it is.`,
    DATA_RULE,
    'The <instruction> is what the person asked for. The <brief>, when present, is a structured reading of that instruction made to help you; where the two disagree, follow the instruction. The <draft>, when present, is the caption already in the composer: use it as source material.',
    NO_INVENTION,
    BRAND_NAME_RULE,
    PLAIN_TEXT_RULE,
    'Write in the language of the instruction.',
    PRECEDENCE_RULE,
    renderSkill(input.platform, input.surface, input.accountKind, {
      maxChars: input.maxChars,
      voiceHashtags: input.voiceHashtags,
    }),
    output,
  ].join('\n');

  const user = [
    `<instruction>\n${asData(input.instruction)}\n</instruction>`,
    input.brief
      ? `<brief>\n${asData(JSON.stringify(input.brief))}\n</brief>`
      : '',
    input.draft?.trim() ? `<draft>\n${asData(input.draft)}\n</draft>` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return { system: withBrandVoice(system, input.voice ?? ''), user, fields };
}

/** A reply that was meant to be the JSON object, however broken. */
const LOOKS_LIKE_JSON = /^\s*(?:```|\{)|"(?:title|description)"\s*:/;
const JSON_STRING_FIELD = /"(title|description)"\s*:\s*"((?:[^"\\]|\\.)*)"/gs;

/**
 * The string fields of an object a fallback model wrote nearly right: raw
 * line breaks inside the strings (which JSON.parse refuses), a code fence
 * around it. Only fields that decode cleanly are taken.
 */
function lenientFields(reply: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [, key, raw] of reply.matchAll(JSON_STRING_FIELD)) {
    try {
      const escaped = raw
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
        .replace(/\t/g, '\\t');
      out[key] = JSON.parse(`"${escaped}"`) as string;
    } catch {
      // A field that does not decode is left out.
    }
  }
  return out;
}

/**
 * The fields of a reply; `null` when a title-and-description reply is not
 * usable. A reply that is plain prose is taken whole as the description, so
 * the writing is not lost; one that was meant to be JSON but cannot be read
 * is refused, so braces and quotes never reach a caption.
 */
export function parseCaptionReply(
  reply: string,
  fields: CaptionFields,
): { text: string; title?: string } | null {
  if (fields === 'caption') return { text: reply.trim() };
  const parsed: Record<string, unknown> =
    firstJsonObject(reply) ?? lenientFields(reply);
  const description = parsed.description;
  if (typeof description === 'string' && description.trim()) {
    const title = parsed.title;
    return typeof title === 'string' && title.trim()
      ? { title: title.trim(), text: description.trim() }
      : { text: description.trim() };
  }
  return LOOKS_LIKE_JSON.test(reply) ? null : { text: reply.trim() };
}

/** One shortening pass for a channel over its limit. Never charged. */
export function repairPrompt(input: {
  platform: AiPlatform;
  cap: number;
  text: string;
}): { system: string; user: string } {
  const { name } = PLATFORM_SKILLS[input.platform];
  const target = Math.floor(input.cap * REPAIR_SHARE);
  return {
    system: [
      `You shorten a ${name} post to at most ${target} characters.`,
      DATA_RULE,
      'Keep every URL, @mention and hashtag exactly as written, and keep its language, meaning and facts. Cut words, never facts the post depends on. Add nothing.',
      PLAIN_TEXT_RULE,
      'Reply with the shortened post only.',
    ].join('\n'),
    user: `<post>\n${asData(input.text)}\n</post>`,
  };
}

/**
 * `asData` writes `<` and `>` as `‹` and `›` so data cannot close our tags.
 * A model that rewrites the text echoes them; put the real characters back
 * when the source never had the look-alikes.
 */
export function restoreEscapes(reply: string, source: string): string {
  let out = reply;
  if (!source.includes('‹')) out = out.replace(/‹/g, '<');
  if (!source.includes('›')) out = out.replace(/›/g, '>');
  return out;
}
