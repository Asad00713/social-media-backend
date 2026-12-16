import { Transform } from 'class-transformer';
import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import {
  LIBRARY_CATEGORIES,
  type LibraryCategory,
} from '../lib/library-template';
import { LANGUAGE_PATTERN, languageTransform } from './create-draft.dto';

/**
 * Meta's topic enum, passed through unread (reconcile #32): the documented
 * values are ACCOUNT_UPDATE, CUSTOMER_FEEDBACK, ORDER_MANAGEMENT and PAYMENTS;
 * the rest wait for live test L14. Only the charset is checked.
 */
export const LIBRARY_TOPIC_PATTERN = /^[A-Z_]{1,64}$/;

/**
 * `GET /library?wabaId=&category=&language=&search=&topic=&after=`
 * (spec 5.13). Matches the FE's `LibraryQuery` plus the `after` cursor.
 */
export class LibraryQueryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  wabaId!: string;

  @IsIn([...LIBRARY_CATEGORIES])
  category!: LibraryCategory;

  @IsOptional()
  @Transform(languageTransform)
  @IsString()
  @Matches(LANGUAGE_PATTERN)
  language?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @IsOptional()
  @IsString()
  @Matches(LIBRARY_TOPIC_PATTERN)
  topic?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  after?: string;
}
