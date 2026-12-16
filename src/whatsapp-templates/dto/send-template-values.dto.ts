// Request body for sending a template with values (spec §5.10). Mirrors
// `TemplateSendValues` in types/send-contract.ts; change both together.
// The shape of `header` is checked by `compileSendComponents`, which reads the
// stored template and reports every problem as a 422 issue.

import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import type { TemplateSendValues } from '../types/send-contract';

const COMPONENTS = ['HEADER', 'BODY', 'BUTTON', 'CARD_BODY', 'CARD_BUTTON'];

export class VariableValueDto {
  @IsIn(COMPONENTS)
  component!: TemplateSendValues['variables'][number]['component'];

  @IsString()
  @Length(1, 64)
  key!: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(9)
  buttonIndex?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(9)
  cardIndex?: number;

  @IsString()
  @MaxLength(1024)
  value!: string;
}

export class CardMediaLinkDto {
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(2000)
  link!: string;
}

export class CardMediaDto {
  @IsInt()
  @Min(0)
  @Max(9)
  cardIndex!: number;

  @ValidateNested()
  @Type(() => CardMediaLinkDto)
  media!: CardMediaLinkDto;
}

export class TemplateSendValuesDto implements TemplateSendValues {
  @IsOptional()
  @IsObject()
  header?: TemplateSendValues['header'];

  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => VariableValueDto)
  variables!: VariableValueDto[];

  @IsOptional()
  @IsString()
  @MaxLength(20)
  copyCode?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => CardMediaDto)
  cards?: CardMediaDto[];

  @IsOptional()
  @IsISO8601()
  ltoExpiresAt?: string;
}
