import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  buildMessage,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  MaxLength,
  NotContains,
  ValidateBy,
  ValidateIf,
  ValidateNested,
  type ValidationOptions,
} from 'class-validator';
import {
  LIBRARY_CATEGORIES,
  type LibraryCategory,
} from '../lib/library-template';
import { isTemplatePhone } from '../lib/template-phone';
import { BUTTONS_MAX, URL_MAX } from '../whatsapp-template-limits';
import { LANGUAGE_PATTERN, languageTransform } from './create-draft.dto';

/** Meta's one dynamic suffix, appended by the server (reconcile #33). */
const URL_SUFFIX = '{{1}}';

/** A suffix example is one run of URL characters: no spaces. */
const NO_WHITESPACE = /^\S+$/;

/** E.164 as written: "+", then 2 to 15 digits, no spaces or punctuation. */
const E164 = /^\+[1-9]\d{1,14}$/;

/** Meta's library names are snake_case ids. */
const LIBRARY_NAME = /^[A-Za-z0-9_]+$/;

/**
 * A number in E.164 that the template phone rule accepts (`isTemplatePhone`,
 * the same rule as the FE): "+" and the country code, nothing to rewrite.
 */
export function IsTemplateE164(
  validationOptions?: ValidationOptions,
): PropertyDecorator {
  return ValidateBy(
    {
      name: 'isTemplateE164',
      validator: {
        validate: (value: unknown) => {
          if (typeof value !== 'string') return false;
          // Already in E.164 (sent to Meta as is), and a number the template
          // phone rule accepts: the same check as the builder's.
          return E164.test(value) && isTemplatePhone(value);
        },
        defaultMessage: buildMessage(
          (eachPrefix) =>
            `${eachPrefix}$property must be a phone number in E.164 form, such as +15550134`,
          validationOptions,
        ),
      },
    },
    validationOptions,
  );
}

/** A website button's input: the fixed URL, and the suffix example if dynamic. */
export class LibraryUrlInputDto {
  /** Without `{{1}}`: the server appends it when there is a suffix example. */
  @IsString()
  @MaxLength(URL_MAX - URL_SUFFIX.length)
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @NotContains('{{')
  baseUrl!: string;

  /** The suffix value only (`1042`); null for a static URL. */
  @IsOptional()
  @IsString()
  @MaxLength(URL_MAX)
  @Matches(NO_WHITESPACE)
  @NotContains('{{')
  urlSuffixExample!: string | null;
}

/**
 * One button input (reconcile #33): `{ type: 'URL', url }` or
 * `{ type: 'PHONE_NUMBER', phoneNumber }`. Each field is checked only for
 * its own type.
 */
export class LibraryButtonInputDto {
  @IsIn(['URL', 'PHONE_NUMBER'])
  type!: 'URL' | 'PHONE_NUMBER';

  @ValidateIf((o: LibraryButtonInputDto) => o.type === 'URL')
  @IsObject()
  @ValidateNested()
  @Type(() => LibraryUrlInputDto)
  url?: LibraryUrlInputDto;

  @ValidateIf((o: LibraryButtonInputDto) => o.type === 'PHONE_NUMBER')
  @IsString()
  @IsTemplateE164()
  phoneNumber?: string;
}

/**
 * `POST /library/use` (spec 5.13). Matches the FE's `LibraryUseBody`.
 * `name` is capped far above Meta's 512 on purpose: an over-long name reaches
 * the name check and is answered 422 `name.length`, as on submit.
 */
export class UseLibraryTemplateDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  wabaId!: string;

  @IsString()
  @MaxLength(512)
  @Matches(LIBRARY_NAME)
  libraryTemplateName!: string;

  @IsString()
  @MaxLength(600)
  name!: string;

  @Transform(languageTransform)
  @IsString()
  @Matches(LANGUAGE_PATTERN)
  language!: string;

  @IsIn([...LIBRARY_CATEGORIES])
  category!: LibraryCategory;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(BUTTONS_MAX.total)
  @ValidateNested({ each: true })
  @Type(() => LibraryButtonInputDto)
  buttonInputs?: LibraryButtonInputDto[];
}
