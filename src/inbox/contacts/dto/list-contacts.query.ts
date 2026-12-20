// Hand-rolled on purpose (no package applies): the query-string shape of our
// own contacts list and export routes.

import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** The filters the list and the export share: a search term and tags (AND). */
export class ExportContactsQuery {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  q?: string;

  // `?tag=a` arrives as a string and `?tag=a&tag=b` as an array.
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === undefined ? undefined : Array.isArray(value) ? value : [value],
  )
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  tag?: string[];
}

export class ListContactsQuery extends ExportContactsQuery {
  @IsOptional()
  @IsString()
  @MaxLength(512)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
