import { Transform } from 'class-transformer';
import {
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';
import { LANGUAGE_PATTERN, languageTransform } from './create-draft.dto';

/**
 * `PATCH /drafts/:id` (spec 5.5), the autosave. `draftVersion` is the version
 * the editor last saw; a different stored version is 409 DRAFT_CHANGED. Every
 * other field is optional and only what is sent changes.
 */
export class UpdateDraftDto {
  @IsInt()
  @Min(0)
  draftVersion!: number;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  name?: string;

  @IsOptional()
  @Transform(languageTransform)
  @IsString()
  @Matches(LANGUAGE_PATTERN)
  language?: string;

  @IsOptional()
  @IsObject()
  spec?: object;
}
