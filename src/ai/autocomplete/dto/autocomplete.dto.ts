import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import {
  AUTOCOMPLETE_SURFACES,
  type AutocompleteSurface,
} from '../lib/completion-prompt';

/** The longest text before the cursor accepted, in characters. */
export const AUTOCOMPLETE_TEXT_MAX = 2000;
/** The longest text after the cursor accepted, in characters. */
export const AUTOCOMPLETE_AFTER_MAX = 500;

/** `POST /ai/autocomplete`. */
export class AutocompleteDto {
  @IsUUID()
  workspaceId!: string;

  @IsIn(AUTOCOMPLETE_SURFACES)
  surface!: AutocompleteSurface;

  /** The text BEFORE the cursor. */
  @IsString()
  @MaxLength(AUTOCOMPLETE_TEXT_MAX)
  text!: string;

  /** The text after the cursor, if any. */
  @IsOptional()
  @IsString()
  @MaxLength(AUTOCOMPLETE_AFTER_MAX)
  after?: string;

  /** Composer: the platform of the channel being written for. */
  @IsOptional()
  @IsString()
  @MaxLength(32)
  @Matches(/^[a-z_]+$/)
  platform?: string;

  /** Inbox: the conversation being replied to. */
  @IsOptional()
  @IsUUID()
  conversationId?: string;
}
