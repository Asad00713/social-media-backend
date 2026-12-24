import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Absent is fine, null is not: these columns can't be cleared. */
const IfSent = () => ValidateIf((_o, value) => value !== undefined);

export class CreateWhatsAppCampaignDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name!: string;

  /** Needed only when the workspace has more than one number. */
  @IfSent()
  @IsInt()
  channelId?: number;
}

export class QuietHoursDto {
  @IsBoolean()
  enabled!: boolean;

  @Matches(HHMM)
  from!: string;

  @Matches(HHMM)
  to!: string;
}

export class UpdateWhatsAppCampaignDto {
  @IfSent()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  name?: string;

  @IfSent()
  @IsInt()
  channelId?: number;

  @IfSent()
  @IsBoolean()
  clearMessage?: boolean;

  // 'repeat' arrives with the repeating campaigns.
  @IsOptional()
  @IsIn(['now', 'later'])
  sendMode?: 'now' | 'later' | null;

  @IsOptional()
  @IsISO8601({ strict: true })
  startAt?: string | null;

  @IfSent()
  @ValidateNested()
  @Type(() => QuietHoursDto)
  quietHours?: QuietHoursDto;

  /** Null = people messaged recently are not left out. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  skipRecentDays?: number | null;
}
