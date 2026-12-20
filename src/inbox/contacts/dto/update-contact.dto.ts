// Hand-rolled on purpose (no package applies): the body of our own edit-contact
// route. A field left out is unchanged; null clears name, phone or email.

import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  ValidateIf,
} from 'class-validator';

export class UpdateContactDto {
  // IsOptional skips both undefined and null, which is exactly "unchanged or clear".
  @IsOptional()
  @IsString()
  @MaxLength(255)
  name?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  phone?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(320)
  email?: string | null;

  @ValidateIf((_, v) => v !== undefined)
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  tags?: string[];

  @ValidateIf((_, v) => v !== undefined)
  @IsString()
  @Length(2, 2)
  defaultCountry?: string;
}
