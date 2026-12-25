import { Type } from 'class-transformer';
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
} from 'class-validator';
import type {
  Repeat,
  WaSendMode,
} from '../../drizzle/schema/whatsapp-campaigns.schema';
import { IsInstant, IsNested, Tidy } from './validators';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Absent is fine, null is not: these columns can't be cleared. */
const IfSent = () => ValidateIf((_o, value) => value !== undefined);

export class CreateWhatsAppCampaignDto {
  @Tidy()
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

const WEEKLY: Repeat['every'][] = ['week', 'two_weeks'];

export class RepeatDto {
  @IsIn(['week', 'two_weeks', 'month'])
  every!: Repeat['every'];

  /** 0 = Sunday. */
  @ValidateIf((o: RepeatDto) => WEEKLY.includes(o.every))
  @IsInt()
  @Min(0)
  @Max(6)
  weekday!: number;

  @ValidateIf((o: RepeatDto) => o.every === 'month')
  @IsInt()
  @Min(1)
  @Max(31)
  monthDay!: number;

  @Matches(HHMM)
  time!: string;

  /** The last day it can go, in the workspace's zone. */
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  until!: string;
}

/** Only what belongs to the kind of repeat is stored. */
export const toRepeat = (dto: RepeatDto): Repeat => {
  const { every, time, until } = dto;
  return every === 'month'
    ? { every, monthDay: dto.monthDay, time, until }
    : { every, weekday: dto.weekday, time, until };
};

export class UpdateWhatsAppCampaignDto {
  @IfSent()
  @Tidy()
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

  @IsOptional()
  @IsIn(['now', 'later', 'repeat'])
  sendMode?: WaSendMode | null;

  @IfSent()
  @IsNested()
  @Type(() => RepeatDto)
  repeat?: RepeatDto;

  @IsOptional()
  @IsInstant()
  startAt?: string | null;

  @IfSent()
  @IsNested()
  @Type(() => QuietHoursDto)
  quietHours?: QuietHoursDto;

  /** Null = people messaged recently are not left out. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  skipRecentDays?: number | null;
}
