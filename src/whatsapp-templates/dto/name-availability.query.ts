import { IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

/**
 * `GET /name-availability?wabaId=&name=&language=&excludeId=` (spec 5.6.1).
 * `name` is capped far above Meta's 512 on purpose: an over-long name must
 * reach the service and be answered `invalid`, not bounced as a 400.
 */
export class NameAvailabilityQuery {
  @IsString()
  @MaxLength(64)
  wabaId!: string;

  @IsString()
  @MaxLength(600)
  name!: string;

  @IsString()
  @MaxLength(32)
  language!: string;

  @IsOptional()
  @IsUUID()
  excludeId?: string;
}
