// "This reads like Marketing" (spec §6.3): a plain phrase-list match on a
// UTILITY template's header and body text. A port of the frontend's
// `lib/category-hint.ts`, regex sources copied literally: the phrases are
// matched `gi` WITHOUT `u` (ASCII `\b` and `\d`, so "désale" matches "sale"),
// header and body are scanned on their own, and `bodyHash` is the same
// FNV-1a. Change both sides together.

/** The `code` entry in `PROMO_PHRASES`: it matches the word, then `qualifiesCode` decides. */
const CODE_PHRASE = /\bcode\b/i;

/** §6.3 order. Matches are listed in this order, not in the order they sit in the text. */
export const PROMO_PHRASES: readonly RegExp[] = [
  /\d+\s?%\s?off/i,
  /%\s?off/i,
  /\boff your next\b/i,
  /\bdiscount\b/i,
  /\bcoupon\b/i,
  CODE_PHRASE,
  /\bpromo\b/i,
  /\bpromotion\b/i,
  /\bsale\b/i,
  /\bdeal\b/i,
  /\boffer\b/i,
  /\bfree\b/i,
  /\bbuy\b/i,
  /\blimited time\b/i,
  /\bshop now\b/i,
  /\bnew arrivals\b/i,
  /\bsave\b/i,
];

/** How far after `code` a variable or an all-caps token still counts. */
const CODE_LOOKAHEAD_TOKENS = 3;
const ALL_CAPS_TOKEN = /^[A-Z0-9]*[A-Z][A-Z0-9]*$/;
const ALL_CAPS_MIN_LENGTH = 3;
const VARIABLE_IN_TOKEN = /\{\{[^{}]*\}\}/;
const EDGE_PUNCTUATION = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

interface Match {
  phrase: number;
  start: number;
  end: number;
  text: string;
}

const trimPunctuation = (token: string) => token.replace(EDGE_PUNCTUATION, '');
const tokensOf = (text: string) => text.split(/\s+/).filter(Boolean);

/** §6.3: `code` counts beside a variable or a CAPS token after it, or right after "use". */
function qualifiesCode(text: string, start: number, end: number): boolean {
  const after = tokensOf(text.slice(end)).slice(0, CODE_LOOKAHEAD_TOKENS);
  const isNearVariable = after.some((token) => VARIABLE_IN_TOKEN.test(token));
  const isNearCaps = after.some((token) => {
    const trimmed = trimPunctuation(token);
    return (
      trimmed.length >= ALL_CAPS_MIN_LENGTH && ALL_CAPS_TOKEN.test(trimmed)
    );
  });
  const previous = tokensOf(text.slice(0, start)).at(-1);
  const followsUse =
    previous !== undefined && trimPunctuation(previous).toLowerCase() === 'use';
  return isNearVariable || isNearCaps || followsUse;
}

const overlaps = (taken: Match[], start: number, end: number) =>
  taken.some((m) => start < m.end && m.start < end);

/** One match per phrase: its first occurrence that qualifies and sits inside no earlier match. */
function scan(text: string): Match[] {
  const found: Match[] = [];
  PROMO_PHRASES.forEach((phrase, index) => {
    for (const m of text.matchAll(new RegExp(phrase.source, 'gi'))) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (overlaps(found, start, end)) continue;
      if (phrase === CODE_PHRASE && !qualifiesCode(text, start, end)) continue;
      found.push({ phrase: index, start, end, text: m[0] });
      return;
    }
  });
  return found;
}

/** The promotional phrases in `text`, as written, in §6.3 list order with overlaps dropped. */
export function findPromotionalPhrases(text: string): string[] {
  return scan(text).map((m) => m.text);
}

/**
 * The same over several texts (header, body), each scanned on its own so a
 * phrase never spans two. Merged in list order; a phrase found in more than
 * one is listed once, as written in its first text.
 */
export function findPromotionalPhrasesIn(texts: readonly string[]): string[] {
  const byPhrase = new Map<number, string>();
  for (const text of texts)
    for (const m of scan(text))
      if (!byPhrase.has(m.phrase)) byPhrase.set(m.phrase, m.text);
  return [...byPhrase.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, text]) => text);
}

/**
 * Names "Keep Utility" for this exact body: 32-bit FNV-1a over the UTF-8
 * bytes, as 8 lowercase hex digits. An equality key, never a secret.
 */
export function bodyHash(text: string): string {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}
