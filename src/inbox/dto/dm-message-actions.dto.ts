import {
  IsString,
  Matches,
  MaxLength,
  Validate,
  ValidateIf,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';

/** Longest emoji we take: a ZWJ family with skin tones fits, a sentence does not. */
export const REACTION_EMOJI_MAX = 16;
export const EDIT_TEXT_MAX = 10_000;

const SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });
/** A pictograph, a flag letter or a keycap: what every emoji has. */
const EMOJI_PART = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u;

/** One grapheme that is an emoji (skin tones, ZWJ sequences, flags, keycaps). */
export function isSingleEmoji(value: unknown): value is string {
  if (typeof value !== 'string' || value === '') return false;
  if (value.length > REACTION_EMOJI_MAX) return false;
  const graphemes = SEGMENTER.segment(value)[Symbol.iterator]();
  graphemes.next();
  if (!graphemes.next().done) return false;
  return EMOJI_PART.test(value);
}

@ValidatorConstraint({ name: 'singleEmoji', async: false })
class SingleEmojiConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return isSingleEmoji(value);
  }

  defaultMessage(): string {
    return 'emoji must be one emoji';
  }
}

/** PUT …/messages/:itemId/reaction — our reaction; null removes it. */
export class ReactDto {
  // `null` skips the checks; a missing key does not (undefined !== null).
  @ValidateIf((o: ReactDto) => o.emoji !== null)
  @IsString()
  @Validate(SingleEmojiConstraint)
  emoji: string | null;
}

/** PATCH …/messages/:itemId — the new text of our own text message. */
export class EditDmDto {
  @IsString()
  @MaxLength(EDIT_TEXT_MAX)
  @Matches(/\S/, { message: 'text must not be empty' })
  text: string;
}
