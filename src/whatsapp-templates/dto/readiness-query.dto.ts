import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

/** `GET /readiness?wabaId=&fresh=1` (spec 5.13). `fresh=1` skips the 60 s cache. */
export class ReadinessQueryDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  wabaId!: string;

  @IsOptional()
  @IsIn(['0', '1'])
  fresh?: '0' | '1';
}
