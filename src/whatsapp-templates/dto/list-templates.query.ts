import { Transform, type TransformFnParams } from 'class-transformer';
import {
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import {
  WHATSAPP_TEMPLATE_CATEGORY,
  type WhatsAppTemplateCategory,
} from '../../drizzle/schema/whatsapp-templates.schema';
import {
  LIST_SORTS,
  LIST_STATUS_FILTERS,
  type ListSort,
  type ListStatusFilter,
} from '../types/template-api.types';

/**
 * A repeatable key as an array: `status=active&status=paused` arrives as an
 * array already, a single `status=active` as a string. A comma list is NOT
 * split: commas are the browser URL's form (spec 7.1), not the API's, so
 * `status=active,paused` stays one value and fails `@IsIn` (422).
 */
function toArray({ value }: TransformFnParams): unknown {
  if (value === undefined || value === null) return undefined;
  return Array.isArray(value) ? value : [value];
}

/**
 * `GET /?wabaId=&status=&category=&language=&q=&sort=` (spec 5.3). The
 * multi-selects are repeated keys, as FE-1's `toListSearch` sends them.
 */
export class ListTemplatesQuery {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  wabaId?: string;

  @IsOptional()
  @Transform(toArray)
  @IsArray()
  @IsIn(LIST_STATUS_FILTERS, { each: true })
  status?: ListStatusFilter[];

  @IsOptional()
  @Transform(toArray)
  @IsArray()
  @IsIn(WHATSAPP_TEMPLATE_CATEGORY, { each: true })
  category?: WhatsAppTemplateCategory[];

  @IsOptional()
  @Transform(toArray)
  @IsArray()
  @IsString({ each: true })
  @MaxLength(32, { each: true })
  language?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  @IsOptional()
  @IsIn(LIST_SORTS)
  sort?: ListSort;
}
