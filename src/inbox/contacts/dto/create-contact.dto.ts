// Hand-rolled on purpose (no package applies): the body of our own add-contact
// route. The caps are the ones the import rows carry too.

import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  ValidateIf,
} from 'class-validator';

export class CreateContactDto {
  @ValidateIf((_, v) => v !== undefined)
  @IsString()
  @MaxLength(255)
  name?: string;

  // The number as typed; the service parses it with the country below.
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

  // ISO-2. Left out when unknown; the service refuses an unsupported one.
  @ValidateIf((_, v) => v !== undefined)
  @IsString()
  @Length(2, 2)
  defaultCountry?: string;

  @IsOptional()
  @IsIn(['manual', 'new_message'])
  source?: 'manual' | 'new_message';
}
