// What counts as one reaction emoji: the ONE rule the request DTO and the
// stored `metadata.reactions` both use, so a reaction the platform got is
// always stored, and so can always be taken away again.
//
// Hand-rolled on purpose (no package applies): a few code-point rules on top
// of the runtime's own grapheme segmenter, for the emoji WhatsApp, Telegram,
// Meta and Discord accept as a reaction. Not general emoji handling.

/**
 * Longest emoji we take, in UTF-16 units: a four-person ZWJ family with skin
 * tones is 19, a tagged flag 14; a sentence does not fit.
 */
export const REACTION_EMOJI_MAX = 32;

const SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** A pictograph, a flag letter or a keycap: what every emoji has. */
const EMOJI_PART = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u;

/** Half of a surrogate pair with no other half: not a character at all. */
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * One grapheme that is an emoji (skin tones, ZWJ sequences, flags, keycaps,
 * letter-like symbols such as ℹ️). Words, digits, custom emoji (`<:name:id>`),
 * two emoji, lone surrogates and anything over REACTION_EMOJI_MAX are not.
 */
export function isReactionEmoji(value: unknown): value is string {
  if (typeof value !== 'string' || value === '') return false;
  if (value.length > REACTION_EMOJI_MAX) return false;
  if (LONE_SURROGATE.test(value)) return false;
  const graphemes = SEGMENTER.segment(value)[Symbol.iterator]();
  graphemes.next();
  if (!graphemes.next().done) return false;
  return EMOJI_PART.test(value);
}
