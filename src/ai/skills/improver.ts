/**
 * The prompt improver: a short, vague ask ("post about our spring menu")
 * becomes a structured brief every channel's writer reads, so the facts and
 * the angle stay the same across channels.
 *
 * It may add structure and an angle, never facts: every URL, number, price,
 * date, @mention and #tag in the brief must be copied from what the person
 * gave (the instruction and the draft). Anything else is dropped here, in
 * code, whatever the model wrote. It never fails a request: an error, a
 * timeout or an unreadable reply is no brief, and the writers use the raw
 * instruction alone.
 */

import { DATA_RULE } from './rules';
import { asData, firstJsonObject } from '../lib/composer-assist';

export interface CaptionBrief {
  language: string;
  goal: string;
  audience: string;
  angle: string;
  keyPoints: string[];
  mustInclude: {
    urls: string[];
    mentions: string[];
    hashtags: string[];
    offer: string;
  };
  cta: string;
  tone: string;
}

/** What the model call returns: its text and what it cost in API tokens. */
export interface LlmReply {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

export interface BriefCallOptions {
  timeoutMs: number;
  maxTokens: number;
  jsonSchema: Record<string, unknown>;
}

export type BriefLlm = (
  system: string,
  user: string,
  opts: BriefCallOptions,
) => Promise<LlmReply>;

export interface ImproveResult {
  brief: CaptionBrief | null;
  inputTokens: number;
  outputTokens: number;
}

/** The improver must not hold the request up: past this, it is skipped. */
export const IMPROVER_TIMEOUT_MS = 2500;
/** Room for low-effort thinking plus a ~250-token brief. */
export const IMPROVER_MAX_TOKENS = 800;

/** An ask shorter than this, with no structure, is "short or vague". */
const VAGUE_MAX_CHARS = 150;
const VAGUE_MAX_WORDS = 25;
const MAX_FIELD = 300;
const MAX_LIST = 8;

/**
 * Whether to run the improver.
 *
 * Rewriting helps an underspecified ask and hurts a detailed one (meaning
 * drift, hallucination), so on `auto` it runs for every multi-channel write,
 * where one shared brief keeps the channels consistent, and for a short,
 * unstructured single-channel ask. Never on `off`.
 */
export function shouldImprove(input: {
  instruction: string;
  channelCount: number;
  improve?: 'auto' | 'off';
}): boolean {
  if (input.improve === 'off') return false;
  if (input.channelCount > 1) return true;
  const text = input.instruction.trim();
  const isStructured = /\n/.test(text) || /^\s*([-*•]|\d+[.)])\s/m.test(text);
  if (isStructured) return false;
  const words = text.split(/\s+/).filter(Boolean).length;
  return text.length < VAGUE_MAX_CHARS || words < VAGUE_MAX_WORDS;
}

const STRING = { type: 'string' } as const;
const STRINGS = { type: 'array', items: STRING } as const;

/** The brief's JSON schema, for structured outputs. */
export const BRIEF_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'language',
    'goal',
    'audience',
    'angle',
    'keyPoints',
    'mustInclude',
    'cta',
    'tone',
  ],
  properties: {
    language: STRING,
    goal: STRING,
    audience: STRING,
    angle: STRING,
    keyPoints: STRINGS,
    mustInclude: {
      type: 'object',
      additionalProperties: false,
      required: ['urls', 'mentions', 'hashtags', 'offer'],
      properties: {
        urls: STRINGS,
        mentions: STRINGS,
        hashtags: STRINGS,
        offer: STRING,
      },
    },
    cta: STRING,
    tone: STRING,
  },
};

export function improverPrompt(input: {
  instruction: string;
  draft?: string;
}): {
  system: string;
  user: string;
} {
  return {
    system: [
      'You turn a request for a social media post into a short structured brief for the copywriters who will write it for each channel.',
      DATA_RULE,
      'Add structure and an angle; never add facts. Every URL, number, price, date, @mention and #hashtag in the brief must be copied exactly from the instruction or the draft. When they give none, leave those fields empty. Never invent results, statistics or quotes.',
      'language: the language the person wrote in. goal: what the post must achieve. audience: who it is for, only if stated or plainly implied, else empty. angle: one line on the approach. keyPoints: the points the post must make, each short. mustInclude: what must appear word for word. cta: the call to action, if any. tone: the tone asked for, if any.',
      'Keep every field short. Reply with the JSON object only.',
    ].join('\n'),
    user: [
      `<instruction>\n${asData(input.instruction)}\n</instruction>`,
      input.draft?.trim() ? `<draft>\n${asData(input.draft)}\n</draft>` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Grounding
// ---------------------------------------------------------------------------

const URLS = /https?:\/\/[^\s<>"'`]+/gi;
const MENTIONS = /(?<![\p{L}\p{N}_])@[\p{L}\p{N}_.]+/gu;
const TAGS = /(?<![\p{L}\p{N}_&#/])#[\p{L}\p{N}_]+/gu;
const NUMBERS = /\d+(?:[.,:]\d+)*/g;

/**
 * Words that carry no fact: function words and the verbs every brief uses
 * ("announce", "introduce"). A key point may add these; every OTHER word in
 * it must come from what the person wrote.
 */
const NON_FACT_WORDS = new Set(
  (
    'a an the and or but of to in on at for from with by about as is are be was were ' +
    'it its this that these those our your their my we you they i us them all every ' +
    'each some any more most so up out off into over than then now just very can will ' +
    'get has have had not no new here there what how why who which when where ' +
    'announce announces announcing announcement introduce introduces introducing ' +
    'launch launches launching meet discover try check see join learn share ' +
    'celebrate available coming soon post posts'
  ).split(' '),
);
/** Below this length a shared prefix is not the same word ("cat" ~ "catalog"). */
const MIN_STEM = 4;
const WORD_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'word' });
const LATIN_WORD = /^[\p{Script=Latin}']+$/u;

function wordsOf(text: string): string[] {
  return [...WORD_SEGMENTER.segment(text.toLowerCase())]
    .filter((s) => s.isWordLike)
    .map((s) => s.segment);
}

/** `menus` ~ `menu`, `dishes` ~ `dish`: one is the other plus an ending. */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= MIN_STEM && long.startsWith(short);
}

/**
 * Every word of `value` that could carry a fact (a name, a product, a place:
 * "fresh strawberries" for "post about our spring menu") appears in the
 * sources. Latin words match by form; other scripts by substring, since
 * Japanese and Chinese words run together.
 */
function contentGrounded(value: string, corpus: Corpus): boolean {
  for (const word of wordsOf(value)) {
    if (NON_FACT_WORDS.has(word) || /^\d/.test(word)) continue;
    const found = LATIN_WORD.test(word)
      ? corpus.words.some((w) => sameWord(w, word))
      : corpus.text.includes(word);
    if (!found) return false;
  }
  return true;
}

function clean(token: string): string {
  return token.replace(/[.,;:!?)\]]+$/, '').toLowerCase();
}

interface Corpus {
  text: string;
  numbers: Set<string>;
  words: string[];
}

function corpusOf(sources: string[]): Corpus {
  const text = sources.join('\n').toLowerCase();
  return {
    text,
    numbers: new Set(text.match(NUMBERS) ?? []),
    words: [...new Set(wordsOf(text))],
  };
}

/** Every URL, @mention, #tag and number in `value` appears in the sources. */
function isGrounded(value: string, corpus: Corpus): boolean {
  for (const pattern of [URLS, MENTIONS, TAGS]) {
    for (const token of value.match(pattern) ?? []) {
      if (!corpus.text.includes(clean(token))) return false;
    }
  }
  // Numbers inside a grounded URL are the URL's own; strip URLs first.
  const bare = value.replace(URLS, ' ');
  for (const n of bare.match(NUMBERS) ?? []) {
    if (!corpus.numbers.has(n)) return false;
  }
  return true;
}

function str(value: unknown): string {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().slice(0, MAX_FIELD)
    : '';
}

function strs(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map(str).filter(Boolean).slice(0, MAX_LIST)
    : [];
}

/**
 * The brief with every ungrounded value dropped: a list item goes whole (a
 * key point with an invented "30% lift" is not kept without its number), a
 * single field becomes empty. `null` when the reply is not a brief, or
 * nothing is left.
 */
export function groundBrief(
  raw: unknown,
  sources: string[],
): CaptionBrief | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.goal !== 'string' && !Array.isArray(r.keyPoints)) return null;
  const corpus = corpusOf(sources);
  const one = (v: unknown) => {
    const s = str(v);
    return isGrounded(s, corpus) ? s : '';
  };
  const many = (v: unknown) => strs(v).filter((s) => isGrounded(s, corpus));
  // Key points and the offer are facts: every content word must be the
  // person's own. Goal, angle, cta and tone are structure and may be new.
  const fact = (v: unknown) => {
    const s = one(v);
    return s && contentGrounded(s, corpus) ? s : '';
  };
  const facts = (v: unknown) =>
    many(v).filter((s) => contentGrounded(s, corpus));
  const must =
    r.mustInclude && typeof r.mustInclude === 'object'
      ? (r.mustInclude as Record<string, unknown>)
      : {};
  const brief: CaptionBrief = {
    language: one(r.language),
    goal: one(r.goal),
    audience: one(r.audience),
    angle: one(r.angle),
    keyPoints: facts(r.keyPoints),
    mustInclude: {
      urls: many(must.urls),
      mentions: many(must.mentions),
      hashtags: many(must.hashtags),
      offer: fact(must.offer),
    },
    cta: one(r.cta),
    tone: one(r.tone),
  };
  const hasContent =
    brief.goal || brief.angle || brief.keyPoints.length > 0 || brief.cta;
  return hasContent ? brief : null;
}

const NO_BRIEF: ImproveResult = {
  brief: null,
  inputTokens: 0,
  outputTokens: 0,
};

/**
 * The brief for this ask, grounded; no brief on any failure. A timeout
 * resolves without waiting for the model (the call is also given the same
 * timeout, so it is cancelled rather than left running).
 */
export async function improveInstruction(
  llm: BriefLlm,
  input: { instruction: string; draft?: string },
  timeoutMs: number = IMPROVER_TIMEOUT_MS,
): Promise<ImproveResult> {
  const { system, user } = improverPrompt(input);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    const reply = await Promise.race([
      llm(system, user, {
        timeoutMs,
        maxTokens: IMPROVER_MAX_TOKENS,
        jsonSchema: BRIEF_SCHEMA,
      }),
      timeout,
    ]);
    if (!reply) return { ...NO_BRIEF };
    const brief = groundBrief(firstJsonObject(reply.text), [
      input.instruction,
      input.draft ?? '',
    ]);
    return {
      brief,
      inputTokens: reply.inputTokens,
      outputTokens: reply.outputTokens,
    };
  } catch {
    return { ...NO_BRIEF };
  } finally {
    clearTimeout(timer);
  }
}
