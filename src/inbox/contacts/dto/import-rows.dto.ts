// Hand-rolled on purpose (no package applies): one batch of rows for our own
// contact import. Every field a row can carry is declared, because the global
// ValidationPipe 400s the whole batch on a field it does not know. `email` is
// only a capped string: the service judges it per row, so one bad address
// never refuses the batch.

import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export class ImportRowDto {
  @ValidateIf((_, v) => v !== undefined)
  @IsString()
  @MaxLength(255)
  name?: string;

  @ValidateIf((_, v) => v !== undefined)
  @IsString()
  @MaxLength(32)
  phone?: string;

  @ValidateIf((_, v) => v !== undefined)
  @IsString()
  @MaxLength(320)
  email?: string;

  @ValidateIf((_, v) => v !== undefined)
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  tags?: string[];

  @IsOptional()
  @IsBoolean()
  optedIn?: boolean;
}

export class ImportRowsDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ImportRowDto)
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  rows!: ImportRowDto[];

  @ValidateIf((_, v) => v !== undefined)
  @IsString()
  @Length(2, 2)
  defaultCountry?: string;
}
