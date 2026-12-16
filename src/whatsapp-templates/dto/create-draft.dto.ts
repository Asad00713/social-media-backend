import { Transform, Type, type TransformFnParams } from 'class-transformer';
import {
  Equals,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { toMetaLanguage } from '../lib/template-language';

/** A Meta language code: `en`, `en_US`, `fil`. Checked after `-` → `_`. */
export const LANGUAGE_PATTERN = /^[a-z]{2,3}(_[A-Z]{2})?$/;

/** `en-US` arrives as `en_US` (spec 2.2); anything else is left to `@Matches`. */
export function languageTransform({ value }: TransformFnParams): unknown {
  return typeof value === 'string' ? toMetaLanguage(value) : value;
}

/** The chat a template was made from (lane G, spec 3.3 `origin`). */
export class OriginDto {
  @Equals('inbox_reply')
  kind!: 'inbox_reply';

  @IsString()
  @MaxLength(255)
  threadKey!: string;

  @IsOptional()
  @IsString()
  inboxItemId?: string;

  @IsString()
  @MaxLength(255)
  contactName!: string;
}

/**
 * `POST /drafts` (spec 5.5). `title` and `name` may be empty: the builder
 * creates the draft on the first change. `spec` is only checked for shape
 * here (`checkSpecShape`); Meta's rules wait for submit.
 */
export class CreateDraftDto {
  @IsString()
  @MaxLength(64)
  wabaId!: string;

  @IsString()
  @MaxLength(512)
  title!: string;

  @IsString()
  @MaxLength(512)
  name!: string;

  @Transform(languageTransform)
  @IsString()
  @Matches(LANGUAGE_PATTERN)
  language!: string;

  @IsObject()
  spec!: object;

  @IsOptional()
  @ValidateNested()
  @Type(() => OriginDto)
  origin?: OriginDto;
}
