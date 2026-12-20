// Hand-rolled on purpose (no package applies): the body that opens one of our
// own contact imports, and the importer's opt-in attestation.

import { Type } from 'class-transformer';
import {
  Equals,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Min,
  ValidateNested,
} from 'class-validator';

export class ImportOptInDto {
  @IsInt()
  @Min(1)
  channelId!: number;

  // Only a true attestation is accepted; the FE sends optIn only when ticked.
  @Equals(true)
  attested!: true;
}

export class CreateImportDto {
  @IsString()
  @Length(1, 255)
  fileName!: string;

  @IsIn(['csv', 'vcard'])
  format!: 'csv' | 'vcard';

  @IsBoolean()
  isGoogle!: boolean;

  @IsOptional()
  @ValidateNested()
  @Type(() => ImportOptInDto)
  optIn?: ImportOptInDto;
}
