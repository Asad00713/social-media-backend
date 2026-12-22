import {
  IsString,
  Matches,
  MaxLength,
  Validate,
  ValidateIf,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { isReactionEmoji } from '../conversations/lib/reaction-emoji';

export { REACTION_EMOJI_MAX } from '../conversations/lib/reaction-emoji';
export const EDIT_TEXT_MAX = 10_000;

/**
 * One emoji, by the same rule storage keeps a reaction with
 * (`isReactionEmoji`): what this accepts is always stored.
 */
export function isSingleEmoji(value: unknown): value is string {
  return isReactionEmoji(value);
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
