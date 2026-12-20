// Hand-rolled on purpose (no package applies): the body of our own "already
// saved" lookup. It is a body, never a query string, so a phone is not in a
// URL; the default class-validator messages never quote a value either.

import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

const E164 = /^\+[1-9]\d{6,14}$/;

export class MatchContactsDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @Matches(E164, { each: true })
  phones?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  @MaxLength(320, { each: true })
  emails?: string[];
}
