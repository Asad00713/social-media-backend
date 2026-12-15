import { Transform } from 'class-transformer';
import { IsIn, IsString, Matches } from 'class-validator';
import { LANGUAGE_PATTERN, languageTransform } from './create-draft.dto';

/**
 * `POST /:id/languages` (spec 5.6.5). `language` is a Meta code (`ar`,
 * `en_US`; `en-US` arrives as `en_US`). `startFrom`: a copy of the source's
 * spec, or the type's empty spec.
 */
export class AddLanguageDto {
  @Transform(languageTransform)
  @IsString()
  @Matches(LANGUAGE_PATTERN)
  language!: string;

  @IsIn(['copy', 'empty'])
  startFrom!: 'copy' | 'empty';
}
