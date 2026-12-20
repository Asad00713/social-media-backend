// Hand-rolled on purpose (no package applies): the bodies of our own bulk
// delete and bulk tag routes.

import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsIn,
  IsNotEmpty,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

export class BulkContactIdsDto {
  @IsUUID('all', { each: true })
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  ids!: string[];
}

export class BulkTagsDto extends BulkContactIdsDto {
  // Trimmed first, so a tag of spaces is empty and refused.
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  tag!: string;

  @IsIn(['add', 'remove'])
  action!: 'add' | 'remove';
}
